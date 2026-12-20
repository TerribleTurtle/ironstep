import type { SubsystemHashes } from '../../engine/sim/types.ts';
import {
  SWARM_CONFIG_BYTE_LENGTH,
  decodeCommandPacket,
  decodeTickCommands,
  decodeVarintU32,
  encodeCommandPacket,
  encodeTickCommands,
  encodeVarintU32,
  readSwarmConfigLE,
  writeSwarmConfigLE,
} from '../sim/codec.ts';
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

/** Binary catch-up bundle magic "PFCB" (Pylon Fall Catch-up Bundle) in little-endian u32. */
export const CATCHUP_BUNDLE_MAGIC = 0x42434650 as const;
export const CATCHUP_BUNDLE_VERSION_V1 = 1 as const;
export const CATCHUP_BUNDLE_VERSION = 2 as const;

export const MAX_DISPLAY_NAME_LEN = 32 as const;
export const MAX_DISPLAY_NAME_BYTES = 128 as const;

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

const ROLE_CODE_HOST = 1 as const;
const ROLE_CODE_GUEST = 2 as const;
const ROLE_CODE_SPECTATOR = 3 as const;

const PAUSE_FLAG_FALSE = 0 as const;
const PAUSE_FLAG_TRUE = 1 as const;
const PAUSE_FLAG_OMIT = 2 as const;

const REWIND_REASON_OMIT = 0 as const;
const REWIND_REASON_MANUAL = 1 as const;
const REWIND_REASON_SAFE_SPOT = 2 as const;
const REWIND_REASON_DESYNC = 3 as const;
const REWIND_PROPOSAL_FLAG_CANCELLED = 0x10 as const;
const REWIND_PROPOSAL_FLAG_HAS_DECLINED = 0x20 as const;
const REWIND_PROPOSAL_RESERVED_MASK = 0xc0 as const;

const CURSOR_TOOL_INSPECT = 0 as const;
const CURSOR_TOOL_PLACE = 1 as const;
const CURSOR_TOOL_REMOVE = 2 as const;
const MIN_CURSOR_COORD = -1 as const;
const MAX_CURSOR_COORD = 4096 as const;

export type DesyncSubsystemName =
  | 'units'
  | 'buildings'
  | 'economy'
  | 'rng'
  | 'flow'
  | 'root';

const DESYNC_SUBSYSTEM_BY_CODE: readonly DesyncSubsystemName[] = [
  'root',
  'units',
  'buildings',
  'economy',
  'rng',
  'flow',
  'root',
];

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const ROOM_ID_RE = /^[A-Za-z0-9_-]{3,32}$/;
const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/;
const EVEN_HEX_RE = /^(?:[0-9a-f]{2})*$/;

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
}

function decodeMatchStatusChecked(raw: number): MatchStatus {
  if (raw === MATCH_STATUS_ACTIVE) return MATCH_STATUS_ACTIVE;
  if (raw === MATCH_STATUS_VICTORY) return MATCH_STATUS_VICTORY;
  if (raw === MATCH_STATUS_DEFEAT) return MATCH_STATUS_DEFEAT;
  throw new RangeError(`Invalid wire matchStatus: ${raw}`);
}

function encodeRoleCode(role: RoomRole): number {
  switch (role) {
    case 'host':
      return ROLE_CODE_HOST;
    case 'guest':
      return ROLE_CODE_GUEST;
    case 'spectator':
      return ROLE_CODE_SPECTATOR;
  }
}

function decodeRoleCode(code: number): RoomRole {
  switch (code) {
    case ROLE_CODE_HOST:
      return 'host';
    case ROLE_CODE_GUEST:
      return 'guest';
    case ROLE_CODE_SPECTATOR:
      return 'spectator';
    default:
      throw new RangeError(`Invalid wire role code: ${code}`);
  }
}

function encodeSubsystemCode(subsystem: DesyncSubsystemName): number {
  switch (subsystem) {
    case 'units':
      return 1;
    case 'buildings':
      return 2;
    case 'economy':
      return 3;
    case 'rng':
      return 4;
    case 'flow':
      return 5;
    case 'root':
      return 6;
  }
}

function decodeSubsystemCode(code: number): DesyncSubsystemName {
  const name = DESYNC_SUBSYSTEM_BY_CODE[code];
  if (code < 1 || code > 6 || name === undefined) {
    throw new RangeError(`Invalid desync subsystem code: ${code}`);
  }
  return name;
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

function encodePauseFlagCode(pause: boolean | undefined): number {
  if (pause === undefined) return PAUSE_FLAG_OMIT;
  return pause ? PAUSE_FLAG_TRUE : PAUSE_FLAG_FALSE;
}

function decodePauseFlagCode(pauseCode: number, label: string): boolean | undefined {
  if (pauseCode === PAUSE_FLAG_OMIT) return undefined;
  if (pauseCode === PAUSE_FLAG_TRUE) return true;
  if (pauseCode === PAUSE_FLAG_FALSE) return false;
  throw new RangeError(`Invalid ${label} pauseCode: ${pauseCode}`);
}

export function encodeRewindReasonCode(reason: RewindProposalReason | undefined): number {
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

function encodeCursorToolCode(tool: PeerCursorTool): number {
  switch (tool) {
    case 'inspect':
      return CURSOR_TOOL_INSPECT;
    case 'place':
      return CURSOR_TOOL_PLACE;
    case 'remove':
      return CURSOR_TOOL_REMOVE;
  }
}

function decodeCursorToolCode(code: number): PeerCursorTool {
  switch (code) {
    case CURSOR_TOOL_INSPECT:
      return 'inspect';
    case CURSOR_TOOL_PLACE:
      return 'place';
    case CURSOR_TOOL_REMOVE:
      return 'remove';
    default:
      throw new RangeError(`Invalid wire cursor tool code: ${code}`);
  }
}

function assertCursorCoord(value: number, label: string): void {
  if (
    !Number.isInteger(value) ||
    value < MIN_CURSOR_COORD ||
    value > MAX_CURSOR_COORD
  ) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
}

function assertByteRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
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

// --- Client -> Server Binary Frame Encoders & Decoder ---

export function encodeClientCommandsFrame(
  packet: SwarmCommandPacket,
  config?: SwarmSimConfig,
): Uint8Array {
  const payload = encodeCommandPacket(packet, config);
  if (payload.byteLength + 1 > NET_TUNING.maxCommandPacketBytes) {
    throw new RangeError(
      `Command packet (${payload.byteLength + 1} B) exceeds maxCommandPacketBytes`,
    );
  }
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = WS_C2S_COMMANDS;
  out.set(payload, 1);
  return out;
}

export function encodeClientHeartbeatFrame(hb: ClientHeartbeatPayload): Uint8Array {
  assertU32(hb.branchId, 'heartbeat.branchId');
  assertU32(hb.tick, 'heartbeat.tick');
  decodeMatchStatusChecked(hb.matchStatus);

  const out = new Uint8Array(34);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_HEARTBEAT;
  out[1] = hb.matchStatus & 0xff;
  view.setUint32(2, hb.branchId >>> 0, true);
  view.setUint32(6, hb.tick >>> 0, true);
  view.setUint32(10, hb.hashes.root >>> 0, true);
  view.setUint32(14, hb.hashes.units >>> 0, true);
  view.setUint32(18, hb.hashes.buildings >>> 0, true);
  view.setUint32(22, hb.hashes.economy >>> 0, true);
  view.setUint32(26, hb.hashes.rng >>> 0, true);
  view.setUint32(30, hb.hashes.flow >>> 0, true);
  return out;
}

export function encodeClientSnapshotUploadFrame(
  upload: ClientSnapshotUploadPayload,
): Uint8Array {
  assertU32(upload.branchId, 'snapshotUpload.branchId');
  assertU32(upload.tick, 'snapshotUpload.tick');
  assertU32(upload.rootHash, 'snapshotUpload.rootHash');
  if (
    upload.stateBlob.byteLength === 0 ||
    upload.stateBlob.byteLength > NET_TUNING.maxSnapshotBytes
  ) {
    throw new RangeError(
      `Invalid snapshotUpload byteLength: ${upload.stateBlob.byteLength}`,
    );
  }

  const out = new Uint8Array(13 + upload.stateBlob.byteLength);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_SNAPSHOT_UPLOAD;
  view.setUint32(1, upload.branchId >>> 0, true);
  view.setUint32(5, upload.tick >>> 0, true);
  view.setUint32(9, upload.rootHash >>> 0, true);
  out.set(upload.stateBlob, 13);
  return out;
}

export function encodeClientPauseFrame(branchId: number, paused: boolean): Uint8Array {
  assertU32(branchId, 'pause.branchId');
  const out = new Uint8Array(6);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_PAUSE;
  out[1] = paused ? 1 : 0;
  view.setUint32(2, branchId >>> 0, true);
  return out;
}

export function encodeClientRewindVoteFrame(
  branchId: number,
  targetTick: number,
  pause?: boolean,
  reason?: RewindProposalReason,
): Uint8Array {
  assertU32(branchId, 'rewindVote.branchId');
  assertU32(targetTick, 'rewindVote.targetTick');
  const out = new Uint8Array(10);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_REWIND_VOTE;
  out[1] =
    (encodePauseFlagCode(pause) & 0x03) |
    ((encodeRewindReasonCode(reason) & 0x03) << 2);
  view.setUint32(2, branchId >>> 0, true);
  view.setUint32(6, targetTick >>> 0, true);
  return out;
}

export function encodeClientContinueSandboxFrame(branchId: number): Uint8Array {
  assertU32(branchId, 'continueSandbox.branchId');
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_CONTINUE_SANDBOX;
  view.setUint32(1, branchId >>> 0, true);
  return out;
}

export function encodeClientRewindCancelFrame(branchId: number): Uint8Array {
  assertU32(branchId, 'rewindCancel.branchId');
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_REWIND_CANCEL;
  view.setUint32(1, branchId >>> 0, true);
  return out;
}

export function encodeClientDismissSafeSpotFrame(
  branchId: number,
  safeSpotId: number,
): Uint8Array {
  assertU32(branchId, 'dismissSafeSpot.branchId');
  assertU32(safeSpotId, 'dismissSafeSpot.safeSpotId');
  const out = new Uint8Array(9);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_DISMISS_SAFE_SPOT;
  view.setUint32(1, branchId >>> 0, true);
  view.setUint32(5, safeSpotId >>> 0, true);
  return out;
}

export function encodeClientHostResetFrame(
  payload: ClientHostResetPayload,
): Uint8Array {
  assertByteRange(payload.presetId, 0, 255, 'hostReset.presetId');
  assertByteRange(payload.mapLayoutId, 0, 255, 'hostReset.mapLayoutId');
  assertU32(payload.seed, 'hostReset.seed');
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_HOST_RESET;
  out[1] = payload.presetId & 0xff;
  out[2] = payload.mapLayoutId & 0xff;
  out[3] = payload.paused ? 1 : 0;
  view.setUint32(4, payload.seed >>> 0, true);
  return out;
}

export function encodeClientCursorFrame(payload: ClientCursorPayload): Uint8Array {
  assertByteRange(payload.buildingId, 0, 255, 'cursor.buildingId');
  assertCursorCoord(payload.tileX, 'cursor.tileX');
  assertCursorCoord(payload.tileY, 'cursor.tileY');
  const out = new Uint8Array(7);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_CURSOR;
  out[1] = encodeCursorToolCode(payload.tool);
  out[2] = payload.buildingId & 0xff;
  view.setInt16(3, payload.tileX, true);
  view.setInt16(5, payload.tileY, true);
  return out;
}

export function decodeClientWsFrame(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): ClientWsFrame {
  if (bytes.byteLength < 1) {
    throw new RangeError('Empty client WebSocket binary frame');
  }
  const tag = bytes[0] ?? 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  switch (tag) {
    case WS_C2S_COMMANDS: {
      if (bytes.byteLength > NET_TUNING.maxCommandPacketBytes) {
        throw new RangeError(
          `Client command frame (${bytes.byteLength} B) exceeds maxCommandPacketBytes`,
        );
      }
      const packet = decodeCommandPacket(bytes.subarray(1), config);
      return { type: 'commands', packet };
    }
    case WS_C2S_HEARTBEAT: {
      if (bytes.byteLength !== 34) {
        throw new RangeError(`Invalid heartbeat frame length: ${bytes.byteLength}`);
      }
      const matchStatus = decodeMatchStatusChecked(bytes[1] ?? 0);
      return {
        type: 'heartbeat',
        branchId: view.getUint32(2, true),
        tick: view.getUint32(6, true),
        matchStatus,
        hashes: {
          root: view.getUint32(10, true),
          units: view.getUint32(14, true),
          buildings: view.getUint32(18, true),
          economy: view.getUint32(22, true),
          rng: view.getUint32(26, true),
          flow: view.getUint32(30, true),
        },
      };
    }
    case WS_C2S_SNAPSHOT_UPLOAD: {
      if (
        bytes.byteLength <= 13 ||
        bytes.byteLength - 13 > NET_TUNING.maxSnapshotBytes
      ) {
        throw new RangeError(
          `Invalid snapshotUpload frame length: ${bytes.byteLength}`,
        );
      }
      return {
        type: 'snapshotUpload',
        branchId: view.getUint32(1, true),
        tick: view.getUint32(5, true),
        rootHash: view.getUint32(9, true),
        stateBlob: bytes.slice(13),
      };
    }
    case WS_C2S_PAUSE: {
      if (bytes.byteLength !== 6) {
        throw new RangeError(`Invalid pause frame length: ${bytes.byteLength}`);
      }
      const rawFlag = bytes[1] ?? 0;
      if (rawFlag !== 0 && rawFlag !== 1) {
        throw new RangeError(`Invalid pause flag: ${rawFlag}`);
      }
      return {
        type: 'pause',
        branchId: view.getUint32(2, true),
        paused: rawFlag === 1,
      };
    }
    case WS_C2S_REWIND_VOTE: {
      if (bytes.byteLength !== 10) {
        throw new RangeError(`Invalid rewindVote frame length: ${bytes.byteLength}`);
      }
      const rawFlags = bytes[1] ?? 0;
      if ((rawFlags & 0xf0) !== 0) {
        throw new RangeError(`Non-zero reserved bits in rewindVote flags: ${rawFlags}`);
      }
      const pause = decodePauseFlagCode(rawFlags & 0x03, 'rewindVote');
      const reason = decodeRewindReasonCode((rawFlags >>> 2) & 0x03, 'rewindVote');
      const branchId = view.getUint32(2, true);
      const targetTick = view.getUint32(6, true);
      return {
        type: 'rewindVote',
        branchId,
        targetTick,
        ...(pause !== undefined ? { pause } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
    }
    case WS_C2S_CONTINUE_SANDBOX: {
      if (bytes.byteLength !== 5) {
        throw new RangeError(
          `Invalid continueSandbox frame length: ${bytes.byteLength}`,
        );
      }
      return {
        type: 'continueSandbox',
        branchId: view.getUint32(1, true),
      };
    }
    case WS_C2S_REWIND_CANCEL: {
      if (bytes.byteLength !== 5) {
        throw new RangeError(`Invalid rewindCancel frame length: ${bytes.byteLength}`);
      }
      return {
        type: 'rewindCancel',
        branchId: view.getUint32(1, true),
      };
    }
    case WS_C2S_DISMISS_SAFE_SPOT: {
      if (bytes.byteLength !== 9) {
        throw new RangeError(
          `Invalid dismissSafeSpot frame length: ${bytes.byteLength}`,
        );
      }
      return {
        type: 'dismissSafeSpot',
        branchId: view.getUint32(1, true),
        safeSpotId: view.getUint32(5, true),
      };
    }
    case WS_C2S_HOST_RESET: {
      if (bytes.byteLength !== 8) {
        throw new RangeError(`Invalid hostReset frame length: ${bytes.byteLength}`);
      }
      const rawPaused = bytes[3] ?? 0;
      if (rawPaused !== 0 && rawPaused !== 1) {
        throw new RangeError(`Invalid hostReset paused flag: ${rawPaused}`);
      }
      return {
        type: 'hostReset',
        presetId: bytes[1] ?? 0,
        mapLayoutId: bytes[2] ?? 0,
        paused: rawPaused === 1,
        seed: view.getUint32(4, true),
      };
    }
    case WS_C2S_CURSOR: {
      if (bytes.byteLength !== 7) {
        throw new RangeError(`Invalid cursor frame length: ${bytes.byteLength}`);
      }
      const tool = decodeCursorToolCode(bytes[1] ?? 0);
      const buildingId = bytes[2] ?? 0;
      const tileX = view.getInt16(3, true);
      const tileY = view.getInt16(5, true);
      assertCursorCoord(tileX, 'cursor.tileX');
      assertCursorCoord(tileY, 'cursor.tileY');
      return {
        type: 'cursor',
        tool,
        buildingId,
        tileX,
        tileY,
      };
    }
    default:
      throw new RangeError(`Unknown client WebSocket frame opcode: 0x${tag.toString(16)}`);
  }
}

// --- Server -> Client Binary Frame Encoders & Decoder ---

export function encodeServerTickFrameFromBlob(
  branchId: number,
  tick: number,
  commandsBlob: Uint8Array,
): Uint8Array {
  const branchVarint = encodeVarintU32(branchId);
  const tickVarint = encodeVarintU32(tick);
  const out = new Uint8Array(
    1 + branchVarint.byteLength + tickVarint.byteLength + commandsBlob.byteLength,
  );
  let off = 0;
  out[off] = WS_S2C_TICK;
  off += 1;
  out.set(branchVarint, off);
  off += branchVarint.byteLength;
  out.set(tickVarint, off);
  off += tickVarint.byteLength;
  out.set(commandsBlob, off);
  return out;
}

export function encodeServerTickFrame(
  branchId: number,
  tick: number,
  commands: readonly SwarmCommand[],
  config?: SwarmSimConfig,
): { readonly frame: Uint8Array; readonly commandsBlob: Uint8Array } {
  const commandsBlob =
    commands.length === 0
      ? new Uint8Array([0])
      : encodeTickCommands(commands, config);
  return {
    frame: encodeServerTickFrameFromBlob(branchId, tick, commandsBlob),
    commandsBlob,
  };
}

export function encodeServerWelcomeFrame(welcome: ServerWelcomePayload): Uint8Array {
  assertU32(welcome.seed, 'welcome.seed');
  assertU32(welcome.branchId, 'welcome.branchId');
  assertU32(welcome.currentTick, 'welcome.currentTick');
  decodeMatchStatusChecked(welcome.matchStatus);
  const pausedBySlot = welcome.pausedBySlot ?? 0;
  assertByteRange(pausedBySlot, 0, MAX_PLAYER_COUNT, 'welcome.pausedBySlot');

  const out = new Uint8Array(21 + SWARM_CONFIG_BYTE_LENGTH);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_WELCOME;
  out[1] = welcome.slot & 0xff;
  out[2] = encodeRoleCode(welcome.role);
  out[3] = welcome.paused ? 1 : 0;
  out[4] = welcome.matchStatus & 0xff;
  out[5] = welcome.connectedMask & 0xff;
  out[6] = welcome.uploaderSlot & 0xff;
  out[7] = pausedBySlot & 0xff;
  out[8] = 0;
  view.setUint32(9, welcome.seed >>> 0, true);
  view.setUint32(13, welcome.branchId >>> 0, true);
  view.setUint32(17, welcome.currentTick >>> 0, true);
  writeSwarmConfigLE(welcome.config, out, 21);
  return out;
}

export function encodeServerPauseStateFrame(
  payload: ServerPauseStatePayload,
): Uint8Array {
  assertU32(payload.branchId, 'pauseState.branchId');
  assertU32(payload.currentTick, 'pauseState.currentTick');
  decodeMatchStatusChecked(payload.matchStatus);

  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_PAUSE_STATE;
  out[1] = payload.paused ? 1 : 0;
  out[2] = payload.matchStatus & 0xff;
  out[3] = payload.actorSlot & 0xff;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.currentTick >>> 0, true);
  return out;
}

export function encodeServerRewindProposalFrame(
  payload: ServerRewindProposalPayload,
): Uint8Array {
  assertU32(payload.branchId, 'rewindProposal.branchId');
  assertU32(payload.targetTick, 'rewindProposal.targetTick');
  const declinedMask = (payload.declinedMask ?? 0) & 0xff;
  const hasDeclined = declinedMask !== 0;

  const out = new Uint8Array(hasDeclined ? 14 : 13);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_REWIND_PROPOSAL;
  out[1] = payload.proposerSlot & 0xff;
  out[2] = payload.votesRequired & 0xff;
  out[3] = payload.votedMask & 0xff;
  out[4] =
    (encodePauseFlagCode(payload.pause) & 0x03) |
    ((encodeRewindReasonCode(payload.reason) & 0x03) << 2) |
    (payload.cancelled === true ? REWIND_PROPOSAL_FLAG_CANCELLED : 0) |
    (hasDeclined ? REWIND_PROPOSAL_FLAG_HAS_DECLINED : 0);
  view.setUint32(5, payload.branchId >>> 0, true);
  view.setUint32(9, payload.targetTick >>> 0, true);
  if (hasDeclined) {
    out[13] = declinedMask;
  }
  return out;
}

export function encodeServerRemoteBranchFrame(
  payload: ServerRemoteBranchPayload,
): Uint8Array {
  assertU32(payload.branchId, 'remoteBranch.branchId');
  assertU32(payload.targetTick, 'remoteBranch.targetTick');

  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_REMOTE_BRANCH;
  out[1] = payload.paused ? 1 : 0;
  out[2] = payload.actorSlot & 0xff;
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.targetTick >>> 0, true);
  return out;
}

export function encodeServerPeerRosterFrame(
  payload: ServerPeerRosterPayload,
): Uint8Array {
  assertU32(payload.branchId, 'peerRoster.branchId');
  assertU32(payload.currentTick, 'peerRoster.currentTick');

  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_PEER_ROSTER;
  out[1] = payload.connectedMask & 0xff;
  out[2] = payload.uploaderSlot & 0xff;
  out[3] = payload.playerCount & 0xff;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.currentTick >>> 0, true);
  return out;
}

export function encodeServerSafeSpotFrame(payload: ServerSafeSpotPayload): Uint8Array {
  assertU32(payload.safeSpotId, 'safeSpot.safeSpotId');
  assertU32(payload.branchId, 'safeSpot.branchId');
  assertU32(payload.tick, 'safeSpot.tick');

  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_SAFE_SPOT;
  out[1] = payload.disconnectedSlot & 0xff;
  out[2] = 0;
  out[3] = 0;
  view.setUint32(4, payload.safeSpotId >>> 0, true);
  view.setUint32(8, payload.branchId >>> 0, true);
  view.setUint32(12, payload.tick >>> 0, true);
  return out;
}

export function encodeServerDesyncAlertFrame(
  payload: ServerDesyncAlertPayload,
): Uint8Array {
  assertU32(payload.branchId, 'desyncAlert.branchId');
  assertU32(payload.tick, 'desyncAlert.tick');
  assertU32(payload.hashA, 'desyncAlert.hashA');
  assertU32(payload.hashB, 'desyncAlert.hashB');

  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_DESYNC_ALERT;
  out[1] = payload.slotA & 0xff;
  out[2] = payload.slotB & 0xff;
  out[3] = encodeSubsystemCode(payload.subsystem);
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.tick >>> 0, true);
  view.setUint32(12, payload.hashA >>> 0, true);
  view.setUint32(16, payload.hashB >>> 0, true);
  return out;
}

export function encodeServerErrorFrame(errorCode: number, message: string): Uint8Array {
  const msgBytes = UTF8_ENCODER.encode(message).subarray(
    0,
    NET_TUNING.maxErrorMessageBytes,
  );
  const out = new Uint8Array(2 + msgBytes.byteLength);
  out[0] = WS_S2C_ERROR;
  out[1] = errorCode & 0xff;
  out.set(msgBytes, 2);
  return out;
}

export function encodeServerHashCheckFrame(
  branchId: number,
  tick: number,
): Uint8Array {
  assertU32(branchId, 'hashCheck.branchId');
  assertU32(tick, 'hashCheck.tick');
  const out = new Uint8Array(9);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_HASH_CHECK;
  view.setUint32(1, branchId >>> 0, true);
  view.setUint32(5, tick >>> 0, true);
  return out;
}

function encodePlayerDirectoryRecords(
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

function writePlayerDirectoryRecords(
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

function readPlayerDirectoryRecords(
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

export function encodeServerPlayerDirectoryFrame(
  payload: ServerPlayerDirectoryPayload,
): Uint8Array {
  assertU32(payload.branchId, 'playerDirectory.branchId');
  assertByteRange(payload.playerCount, 1, MAX_PLAYER_COUNT, 'playerDirectory.playerCount');
  assertByteRange(payload.spectatorCount, 0, 255, 'playerDirectory.spectatorCount');
  const { encodedNames, byteLength } = encodePlayerDirectoryRecords(payload.players);

  const out = new Uint8Array(8 + byteLength);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_PLAYER_DIRECTORY;
  out[1] = payload.playerCount & 0xff;
  out[2] = payload.spectatorCount & 0xff;
  out[3] = payload.players.length & 0xff;
  view.setUint32(4, payload.branchId >>> 0, true);
  writePlayerDirectoryRecords(out, 8, payload.players, encodedNames);
  return out;
}

export function encodeServerPendingCommandsFrame(
  payload: ServerPendingCommandsPayload,
  config?: SwarmSimConfig,
): Uint8Array {
  assertU32(payload.branchId, 'pendingCommands.branchId');
  assertU32(payload.tick, 'pendingCommands.tick');
  const targetTick = payload.tick >>> 0;
  const normalized = payload.commands.map((cmd) =>
    cmd.tick === targetTick ? cmd : { ...cmd, tick: targetTick },
  );
  const packetBytes = encodeCommandPacket(
    {
      branchId: payload.branchId,
      tick: targetTick,
      commands: normalized,
    },
    config,
  );
  if (packetBytes.byteLength + 1 > NET_TUNING.maxCommandPacketBytes) {
    throw new RangeError(
      `Pending commands frame (${packetBytes.byteLength + 1} B) exceeds maxCommandPacketBytes`,
    );
  }
  const out = new Uint8Array(1 + packetBytes.byteLength);
  out[0] = WS_S2C_PENDING_COMMANDS;
  out.set(packetBytes, 1);
  return out;
}

export function encodeServerPeerCursorFrame(
  payload: ServerPeerCursorPayload,
): Uint8Array {
  assertByteRange(payload.slot, 1, MAX_PLAYER_COUNT, 'peerCursor.slot');
  assertByteRange(payload.buildingId, 0, 255, 'peerCursor.buildingId');
  assertCursorCoord(payload.tileX, 'peerCursor.tileX');
  assertCursorCoord(payload.tileY, 'peerCursor.tileY');
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_PEER_CURSOR;
  out[1] = payload.slot & 0xff;
  out[2] = encodeCursorToolCode(payload.tool);
  out[3] = payload.buildingId & 0xff;
  view.setInt16(4, payload.tileX, true);
  view.setInt16(6, payload.tileY, true);
  return out;
}

export function encodeServerSafeSpotDismissedFrame(
  payload: ServerSafeSpotDismissedPayload,
): Uint8Array {
  assertU32(payload.branchId, 'safeSpotDismissed.branchId');
  assertU32(payload.safeSpotId, 'safeSpotDismissed.safeSpotId');
  const out = new Uint8Array(9);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_SAFE_SPOT_DISMISSED;
  view.setUint32(1, payload.branchId >>> 0, true);
  view.setUint32(5, payload.safeSpotId >>> 0, true);
  return out;
}

export function encodeServerRoomResetFrame(
  payload: ServerRoomResetPayload,
): Uint8Array {
  assertByteRange(payload.actorSlot, 0, MAX_PLAYER_COUNT, 'roomReset.actorSlot');
  assertU32(payload.seed, 'roomReset.seed');
  assertU32(payload.branchId, 'roomReset.branchId');
  const out = new Uint8Array(12 + SWARM_CONFIG_BYTE_LENGTH);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_ROOM_RESET;
  out[1] = payload.actorSlot & 0xff;
  out[2] = payload.paused ? 1 : 0;
  out[3] = 0;
  view.setUint32(4, payload.seed >>> 0, true);
  view.setUint32(8, payload.branchId >>> 0, true);
  writeSwarmConfigLE(payload.config, out, 12);
  return out;
}

export function decodeServerWsFrame(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): ServerWsFrame {
  if (bytes.byteLength < 1) {
    throw new RangeError('Empty server WebSocket binary frame');
  }
  const tag = bytes[0] ?? 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  switch (tag) {
    case WS_S2C_TICK: {
      const branchRes = decodeVarintU32(bytes, 1);
      const tickRes = decodeVarintU32(bytes, branchRes.nextOffset);
      const commands = decodeTickCommands(
        bytes.subarray(tickRes.nextOffset),
        tickRes.value,
        config,
      );
      return {
        type: 'tick',
        branchId: branchRes.value,
        tick: tickRes.value,
        commands,
      };
    }
    case WS_S2C_WELCOME: {
      const expectedLen = 21 + SWARM_CONFIG_BYTE_LENGTH;
      if (bytes.byteLength !== expectedLen) {
        throw new RangeError(
          `Invalid welcome frame length: ${bytes.byteLength} (expected ${expectedLen})`,
        );
      }
      const slot = bytes[1] ?? 0;
      if (slot > MAX_PLAYER_COUNT) {
        throw new RangeError(`Invalid welcome slot: ${slot}`);
      }
      const role = decodeRoleCode(bytes[2] ?? 0);
      const rawPaused = bytes[3] ?? 0;
      if (rawPaused !== 0 && rawPaused !== 1) {
        throw new RangeError(`Invalid welcome paused flag: ${rawPaused}`);
      }
      const matchStatus = decodeMatchStatusChecked(bytes[4] ?? 0);
      const pausedBySlot = bytes[7] ?? 0;
      if (pausedBySlot > MAX_PLAYER_COUNT) {
        throw new RangeError(`Invalid welcome pausedBySlot: ${pausedBySlot}`);
      }
      const decodedConfig = readSwarmConfigLE(bytes, 21);
      return {
        type: 'welcome',
        slot,
        role,
        paused: rawPaused === 1,
        ...(pausedBySlot > 0 ? { pausedBySlot } : {}),
        matchStatus,
        connectedMask: bytes[5] ?? 0,
        uploaderSlot: bytes[6] ?? 0,
        seed: view.getUint32(9, true),
        branchId: view.getUint32(13, true),
        currentTick: view.getUint32(17, true),
        config: decodedConfig,
      };
    }
    case WS_S2C_PAUSE_STATE: {
      if (bytes.byteLength !== 12) {
        throw new RangeError(`Invalid pauseState frame length: ${bytes.byteLength}`);
      }
      const rawPaused = bytes[1] ?? 0;
      if (rawPaused !== 0 && rawPaused !== 1) {
        throw new RangeError(`Invalid pauseState paused flag: ${rawPaused}`);
      }
      return {
        type: 'pauseState',
        paused: rawPaused === 1,
        matchStatus: decodeMatchStatusChecked(bytes[2] ?? 0),
        actorSlot: bytes[3] ?? 0,
        branchId: view.getUint32(4, true),
        currentTick: view.getUint32(8, true),
      };
    }
    case WS_S2C_REWIND_PROPOSAL: {
      if (bytes.byteLength < 13 || bytes.byteLength > 14) {
        throw new RangeError(
          `Invalid rewindProposal frame length: ${bytes.byteLength}`,
        );
      }
      const rawFlags = bytes[4] ?? 0;
      if ((rawFlags & REWIND_PROPOSAL_RESERVED_MASK) !== 0) {
        throw new RangeError(
          `Non-zero reserved bits in rewindProposal flags: ${rawFlags}`,
        );
      }
      const hasDeclined = (rawFlags & REWIND_PROPOSAL_FLAG_HAS_DECLINED) !== 0;
      const expectedLen = hasDeclined ? 14 : 13;
      if (bytes.byteLength !== expectedLen) {
        throw new RangeError(
          `Invalid rewindProposal frame length: ${bytes.byteLength} (expected ${expectedLen})`,
        );
      }
      const pause = decodePauseFlagCode(rawFlags & 0x03, 'rewindProposal');
      const reason = decodeRewindReasonCode((rawFlags >>> 2) & 0x03, 'rewindProposal');
      const cancelled = (rawFlags & REWIND_PROPOSAL_FLAG_CANCELLED) !== 0;
      const declinedMask = hasDeclined ? (bytes[13] ?? 0) : 0;
      return {
        type: 'rewindProposal',
        proposerSlot: bytes[1] ?? 0,
        votesRequired: bytes[2] ?? 0,
        votedMask: bytes[3] ?? 0,
        ...(declinedMask !== 0 ? { declinedMask } : {}),
        ...(pause !== undefined ? { pause } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        branchId: view.getUint32(5, true),
        targetTick: view.getUint32(9, true),
      };
    }
    case WS_S2C_REMOTE_BRANCH: {
      if (bytes.byteLength !== 12) {
        throw new RangeError(`Invalid remoteBranch frame length: ${bytes.byteLength}`);
      }
      const rawPaused = bytes[1] ?? 0;
      if (rawPaused !== 0 && rawPaused !== 1) {
        throw new RangeError(`Invalid remoteBranch paused flag: ${rawPaused}`);
      }
      return {
        type: 'remoteBranch',
        paused: rawPaused === 1,
        actorSlot: bytes[2] ?? 0,
        branchId: view.getUint32(4, true),
        targetTick: view.getUint32(8, true),
      };
    }
    case WS_S2C_PEER_ROSTER: {
      if (bytes.byteLength !== 12) {
        throw new RangeError(`Invalid peerRoster frame length: ${bytes.byteLength}`);
      }
      return {
        type: 'peerRoster',
        connectedMask: bytes[1] ?? 0,
        uploaderSlot: bytes[2] ?? 0,
        playerCount: bytes[3] ?? 0,
        branchId: view.getUint32(4, true),
        currentTick: view.getUint32(8, true),
      };
    }
    case WS_S2C_SAFE_SPOT: {
      if (bytes.byteLength !== 16) {
        throw new RangeError(`Invalid safeSpot frame length: ${bytes.byteLength}`);
      }
      return {
        type: 'safeSpot',
        disconnectedSlot: bytes[1] ?? 0,
        safeSpotId: view.getUint32(4, true),
        branchId: view.getUint32(8, true),
        tick: view.getUint32(12, true),
      };
    }
    case WS_S2C_DESYNC_ALERT: {
      if (bytes.byteLength !== 20) {
        throw new RangeError(`Invalid desyncAlert frame length: ${bytes.byteLength}`);
      }
      return {
        type: 'desyncAlert',
        slotA: bytes[1] ?? 0,
        slotB: bytes[2] ?? 0,
        subsystem: decodeSubsystemCode(bytes[3] ?? 0),
        branchId: view.getUint32(4, true),
        tick: view.getUint32(8, true),
        hashA: view.getUint32(12, true),
        hashB: view.getUint32(16, true),
      };
    }
    case WS_S2C_ERROR: {
      if (bytes.byteLength < 2 || bytes.byteLength > 2 + NET_TUNING.maxErrorMessageBytes) {
        throw new RangeError(`Invalid error frame length: ${bytes.byteLength}`);
      }
      return {
        type: 'error',
        errorCode: bytes[1] ?? 0,
        message: UTF8_DECODER.decode(bytes.subarray(2)),
      };
    }
    case WS_S2C_HASH_CHECK: {
      if (bytes.byteLength !== 9) {
        throw new RangeError(`Invalid hashCheck frame length: ${bytes.byteLength}`);
      }
      return {
        type: 'hashCheck',
        branchId: view.getUint32(1, true),
        tick: view.getUint32(5, true),
      };
    }
    case WS_S2C_PLAYER_DIRECTORY: {
      if (bytes.byteLength < 8) {
        throw new RangeError(
          `Invalid playerDirectory frame length: ${bytes.byteLength}`,
        );
      }
      const playerCount = bytes[1] ?? 0;
      assertByteRange(playerCount, 1, MAX_PLAYER_COUNT, 'playerDirectory.playerCount');
      const spectatorCount = bytes[2] ?? 0;
      const entryCount = bytes[3] ?? 0;
      const branchId = view.getUint32(4, true);
      const { players, nextOffset } = readPlayerDirectoryRecords(bytes, 8, entryCount);
      if (nextOffset !== bytes.byteLength) {
        throw new RangeError(
          `playerDirectory frame has ${bytes.byteLength - nextOffset} trailing byte(s)`,
        );
      }
      return {
        type: 'playerDirectory',
        branchId,
        playerCount,
        spectatorCount,
        players,
      };
    }
    case WS_S2C_PENDING_COMMANDS: {
      if (bytes.byteLength > NET_TUNING.maxCommandPacketBytes) {
        throw new RangeError(
          `Server pendingCommands frame (${bytes.byteLength} B) exceeds maxCommandPacketBytes`,
        );
      }
      const packet = decodeCommandPacket(bytes.subarray(1), config);
      return {
        type: 'pendingCommands',
        branchId: packet.branchId,
        tick: packet.tick,
        commands: packet.commands,
      };
    }
    case WS_S2C_PEER_CURSOR: {
      if (bytes.byteLength !== 8) {
        throw new RangeError(`Invalid peerCursor frame length: ${bytes.byteLength}`);
      }
      const slot = bytes[1] ?? 0;
      assertByteRange(slot, 1, MAX_PLAYER_COUNT, 'peerCursor.slot');
      const tool = decodeCursorToolCode(bytes[2] ?? 0);
      const buildingId = bytes[3] ?? 0;
      const tileX = view.getInt16(4, true);
      const tileY = view.getInt16(6, true);
      assertCursorCoord(tileX, 'peerCursor.tileX');
      assertCursorCoord(tileY, 'peerCursor.tileY');
      return {
        type: 'peerCursor',
        slot,
        tool,
        buildingId,
        tileX,
        tileY,
      };
    }
    case WS_S2C_SAFE_SPOT_DISMISSED: {
      if (bytes.byteLength !== 9) {
        throw new RangeError(
          `Invalid safeSpotDismissed frame length: ${bytes.byteLength}`,
        );
      }
      return {
        type: 'safeSpotDismissed',
        branchId: view.getUint32(1, true),
        safeSpotId: view.getUint32(5, true),
      };
    }
    case WS_S2C_ROOM_RESET: {
      const expectedLen = 12 + SWARM_CONFIG_BYTE_LENGTH;
      if (bytes.byteLength !== expectedLen) {
        throw new RangeError(
          `Invalid roomReset frame length: ${bytes.byteLength} (expected ${expectedLen})`,
        );
      }
      const actorSlot = bytes[1] ?? 0;
      assertByteRange(actorSlot, 0, MAX_PLAYER_COUNT, 'roomReset.actorSlot');
      const rawPaused = bytes[2] ?? 0;
      if (rawPaused !== 0 && rawPaused !== 1) {
        throw new RangeError(`Invalid roomReset paused flag: ${rawPaused}`);
      }
      const reserved = bytes[3] ?? 0;
      if (reserved !== 0) {
        throw new RangeError(`Non-zero roomReset reserved byte: ${reserved}`);
      }
      return {
        type: 'roomReset',
        actorSlot,
        paused: rawPaused === 1,
        seed: view.getUint32(4, true),
        branchId: view.getUint32(8, true),
        config: readSwarmConfigLE(bytes, 12),
      };
    }
    default:
      throw new RangeError(`Unknown server WebSocket frame opcode: 0x${tag.toString(16)}`);
  }
}

// --- Binary Catch-Up Bundle ("PFCB") Codec ---

export function encodeCatchupBundle(bundle: RoomCatchupBundle): Uint8Array {
  assertU32(bundle.seed, 'catchup.seed');
  assertU32(bundle.branchId, 'catchup.branchId');
  assertU32(bundle.currentTick, 'catchup.currentTick');
  decodeMatchStatusChecked(bundle.matchStatus);

  const versionBytes = UTF8_ENCODER.encode(bundle.simVersion);
  if (versionBytes.byteLength === 0 || versionBytes.byteLength > 64) {
    throw new RangeError(`Invalid catchup simVersion length: ${versionBytes.byteLength}`);
  }

  const encodedReasons: Uint8Array[] = [];
  let safeSpotsBytes = 0;
  for (let i = 0; i < bundle.safeSpots.length; i++) {
    const spot = bundle.safeSpots[i];
    if (spot === undefined) continue;
    const reasonUtf8 = UTF8_ENCODER.encode(spot.reason).subarray(
      0,
      NET_TUNING.maxSafeSpotReasonBytes,
    );
    encodedReasons.push(reasonUtf8);
    safeSpotsBytes += 22 + reasonUtf8.byteLength;
  }

  let tickCommandsBytes = 0;
  for (let i = 0; i < bundle.tickCommands.length; i++) {
    const row = bundle.tickCommands[i];
    if (row === undefined) continue;
    tickCommandsBytes += 8 + row.commandsBlob.byteLength;
  }

  const pausedBySlot = bundle.pausedBySlot ?? 0;
  assertByteRange(pausedBySlot, 0, MAX_PLAYER_COUNT, 'catchup.pausedBySlot');

  const snap = bundle.snapshot;
  const snapBytesLen = snap !== null ? 16 + snap.stateBlob.byteLength : 0;

  const rewindProp = bundle.rewindProposal ?? null;
  if (rewindProp !== null) {
    assertByteRange(
      rewindProp.proposerSlot,
      1,
      MAX_PLAYER_COUNT,
      'catchup.rewindProposal.proposerSlot',
    );
    assertByteRange(
      rewindProp.votesRequired,
      1,
      MAX_PLAYER_COUNT,
      'catchup.rewindProposal.votesRequired',
    );
    assertU32(rewindProp.branchId, 'catchup.rewindProposal.branchId');
    assertU32(rewindProp.targetTick, 'catchup.rewindProposal.targetTick');
  }
  const rewindPropBytesLen = 1 + (rewindProp !== null ? 14 : 0);

  const rawPending = bundle.pendingCommands ?? [];
  const pendingTargetTick = (bundle.currentTick + 1) >>> 0;
  const pendingBlob =
    rawPending.length === 0
      ? null
      : encodeTickCommands(
          rawPending.map((cmd) =>
            cmd.tick === pendingTargetTick ? cmd : { ...cmd, tick: pendingTargetTick },
          ),
          bundle.config,
        );
  if (
    pendingBlob !== null &&
    pendingBlob.byteLength > NET_TUNING.maxCommandPacketBytes
  ) {
    throw new RangeError(
      `Catch-up pendingCommands (${pendingBlob.byteLength} B) exceeds maxCommandPacketBytes`,
    );
  }
  const pendingBytesLen = 4 + (pendingBlob !== null ? pendingBlob.byteLength : 0);

  const spectatorCount = bundle.spectatorCount ?? 0;
  assertByteRange(spectatorCount, 0, 255, 'catchup.spectatorCount');
  const players = bundle.players ?? [];
  const { encodedNames: encodedPlayerNames, byteLength: playerDirBytesLen } =
    encodePlayerDirectoryRecords(players);

  const totalBytes =
    4 + // magic
    2 + // formatVersion
    2 + // simVersionLen
    versionBytes.byteLength +
    12 + // seed, branchId, currentTick
    4 + // paused, matchStatus, hasSnapshot, pausedBySlot
    SWARM_CONFIG_BYTE_LENGTH +
    snapBytesLen +
    4 + // tickCommands.length
    tickCommandsBytes +
    2 + // safeSpots.length
    safeSpotsBytes +
    rewindPropBytesLen +
    pendingBytesLen +
    2 + // spectatorCount, players.length
    playerDirBytesLen;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let off = 0;

  view.setUint32(off, CATCHUP_BUNDLE_MAGIC, true);
  off += 4;
  view.setUint16(off, CATCHUP_BUNDLE_VERSION, true);
  off += 2;
  view.setUint16(off, versionBytes.byteLength, true);
  off += 2;
  out.set(versionBytes, off);
  off += versionBytes.byteLength;

  view.setUint32(off, bundle.seed >>> 0, true);
  off += 4;
  view.setUint32(off, bundle.branchId >>> 0, true);
  off += 4;
  view.setUint32(off, bundle.currentTick >>> 0, true);
  off += 4;

  out[off] = bundle.paused ? 1 : 0;
  out[off + 1] = bundle.matchStatus & 0xff;
  out[off + 2] = snap !== null ? 1 : 0;
  out[off + 3] = pausedBySlot & 0xff;
  off += 4;

  writeSwarmConfigLE(bundle.config, out, off);
  off += SWARM_CONFIG_BYTE_LENGTH;

  if (snap !== null) {
    assertU32(snap.tick, 'snapshot.tick');
    assertU32(snap.branchId, 'snapshot.branchId');
    assertU32(snap.rootHash, 'snapshot.rootHash');
    view.setUint32(off, snap.tick >>> 0, true);
    view.setUint32(off + 4, snap.branchId >>> 0, true);
    view.setUint32(off + 8, snap.rootHash >>> 0, true);
    view.setUint32(off + 12, snap.stateBlob.byteLength >>> 0, true);
    off += 16;
    out.set(snap.stateBlob, off);
    off += snap.stateBlob.byteLength;
  }

  view.setUint32(off, bundle.tickCommands.length >>> 0, true);
  off += 4;
  for (let i = 0; i < bundle.tickCommands.length; i++) {
    const row = bundle.tickCommands[i];
    if (row === undefined) continue;
    assertU32(row.tick, 'tickCommands.tick');
    view.setUint32(off, row.tick >>> 0, true);
    view.setUint32(off + 4, row.commandsBlob.byteLength >>> 0, true);
    off += 8;
    out.set(row.commandsBlob, off);
    off += row.commandsBlob.byteLength;
  }

  view.setUint16(off, encodedReasons.length, true);
  off += 2;
  let reasonIdx = 0;
  for (let i = 0; i < bundle.safeSpots.length; i++) {
    const spot = bundle.safeSpots[i];
    if (spot === undefined) continue;
    const reasonUtf8 = encodedReasons[reasonIdx] ?? new Uint8Array(0);
    reasonIdx++;
    assertU32(spot.id, 'safeSpot.id');
    assertU32(spot.branchId, 'safeSpot.branchId');
    assertU32(spot.tick, 'safeSpot.tick');
    view.setUint32(off, spot.id >>> 0, true);
    view.setUint32(off + 4, spot.branchId >>> 0, true);
    view.setUint32(off + 8, spot.tick >>> 0, true);
    view.setFloat64(off + 12, spot.createdAt, true);
    view.setUint16(off + 20, reasonUtf8.byteLength, true);
    off += 22;
    out.set(reasonUtf8, off);
    off += reasonUtf8.byteLength;
  }

  if (rewindProp === null) {
    out[off] = 0;
    off += 1;
  } else {
    out[off] = 1;
    out[off + 1] = rewindProp.proposerSlot & 0xff;
    out[off + 2] = rewindProp.votesRequired & 0xff;
    out[off + 3] = rewindProp.votedMask & 0xff;
    out[off + 4] = rewindProp.declinedMask & 0xff;
    out[off + 5] =
      (encodePauseFlagCode(rewindProp.pause) & 0x03) |
      ((encodeRewindReasonCode(rewindProp.reason) & 0x03) << 2);
    out[off + 6] = 0;
    view.setUint32(off + 7, rewindProp.branchId >>> 0, true);
    view.setUint32(off + 11, rewindProp.targetTick >>> 0, true);
    off += 15;
  }

  if (pendingBlob === null) {
    view.setUint32(off, 0, true);
    off += 4;
  } else {
    view.setUint32(off, pendingBlob.byteLength >>> 0, true);
    off += 4;
    out.set(pendingBlob, off);
    off += pendingBlob.byteLength;
  }

  out[off] = spectatorCount & 0xff;
  out[off + 1] = players.length & 0xff;
  off += 2;
  writePlayerDirectoryRecords(out, off, players, encodedPlayerNames);

  return out;
}

export function decodeCatchupBundle(bytes: Uint8Array): RoomCatchupBundle {
  if (bytes.byteLength < 8) {
    throw new RangeError(`Catch-up bundle too short (${bytes.byteLength} B)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;

  const magic = view.getUint32(off, true);
  off += 4;
  if (magic !== CATCHUP_BUNDLE_MAGIC) {
    throw new RangeError(`Invalid catch-up bundle magic: 0x${magic.toString(16)}`);
  }

  const version = view.getUint16(off, true);
  off += 2;
  if (
    version !== CATCHUP_BUNDLE_VERSION_V1 &&
    version !== CATCHUP_BUNDLE_VERSION
  ) {
    throw new RangeError(`Unsupported catch-up bundle version: ${version}`);
  }

  const versionLen = view.getUint16(off, true);
  off += 2;
  if (
    versionLen === 0 ||
    versionLen > 64 ||
    off + versionLen + 16 + SWARM_CONFIG_BYTE_LENGTH + 6 > bytes.byteLength
  ) {
    throw new RangeError('Truncated catch-up bundle header');
  }

  const simVersion = UTF8_DECODER.decode(bytes.subarray(off, off + versionLen));
  off += versionLen;

  const seed = view.getUint32(off, true);
  const branchId = view.getUint32(off + 4, true);
  const currentTick = view.getUint32(off + 8, true);
  off += 12;

  const rawPaused = bytes[off] ?? 0;
  if (rawPaused !== 0 && rawPaused !== 1) {
    throw new RangeError(`Invalid catch-up paused flag: ${rawPaused}`);
  }
  const matchStatus = decodeMatchStatusChecked(bytes[off + 1] ?? 0);
  const hasSnapshot = bytes[off + 2] ?? 0;
  if (hasSnapshot !== 0 && hasSnapshot !== 1) {
    throw new RangeError(`Invalid catch-up hasSnapshot flag: ${hasSnapshot}`);
  }
  const pausedBySlot = bytes[off + 3] ?? 0;
  if (pausedBySlot > MAX_PLAYER_COUNT) {
    throw new RangeError(`Invalid catch-up pausedBySlot: ${pausedBySlot}`);
  }
  off += 4;

  const config = readSwarmConfigLE(bytes, off);
  off += SWARM_CONFIG_BYTE_LENGTH;

  let snapshot: RoomSnapshotRecord | null = null;
  if (hasSnapshot === 1) {
    if (off + 16 > bytes.byteLength) {
      throw new RangeError('Truncated catch-up snapshot header');
    }
    const snapTick = view.getUint32(off, true);
    const snapBranchId = view.getUint32(off + 4, true);
    const rootHash = view.getUint32(off + 8, true);
    const blobLen = view.getUint32(off + 12, true);
    off += 16;
    if (
      blobLen === 0 ||
      blobLen > NET_TUNING.maxSnapshotBytes ||
      off + blobLen > bytes.byteLength
    ) {
      throw new RangeError(`Invalid catch-up snapshot blob length: ${blobLen}`);
    }
    snapshot = {
      tick: snapTick,
      branchId: snapBranchId,
      rootHash,
      stateBlob: bytes.slice(off, off + blobLen),
    };
    off += blobLen;
  }

  if (off + 4 > bytes.byteLength) {
    throw new RangeError('Truncated catch-up tickCommands count');
  }
  const cmdRowCount = view.getUint32(off, true);
  off += 4;
  if (cmdRowCount * 8 > bytes.byteLength - off) {
    throw new RangeError(`Truncated catch-up tickCommands rows (${cmdRowCount})`);
  }

  const tickCommands: RoomTickCommandRow[] = [];
  for (let i = 0; i < cmdRowCount; i++) {
    if (off + 8 > bytes.byteLength) {
      throw new RangeError('Truncated catch-up tickCommand entry');
    }
    const tick = view.getUint32(off, true);
    const blobLen = view.getUint32(off + 4, true);
    off += 8;
    if (
      blobLen > NET_TUNING.maxCommandPacketBytes ||
      off + blobLen > bytes.byteLength
    ) {
      throw new RangeError(`Invalid catch-up tickCommand blobLen: ${blobLen}`);
    }
    tickCommands.push({
      tick,
      commandsBlob: bytes.slice(off, off + blobLen),
    });
    off += blobLen;
  }

  if (off + 2 > bytes.byteLength) {
    throw new RangeError('Truncated catch-up safeSpots count');
  }
  const safeSpotCount = view.getUint16(off, true);
  off += 2;
  if (safeSpotCount > NET_TUNING.maxSafeSpots * 4) {
    throw new RangeError(`Excessive catch-up safeSpots count: ${safeSpotCount}`);
  }

  const safeSpots: RoomSafeSpotRecord[] = [];
  for (let i = 0; i < safeSpotCount; i++) {
    if (off + 22 > bytes.byteLength) {
      throw new RangeError('Truncated catch-up safeSpot header');
    }
    const id = view.getUint32(off, true);
    const spotBranchId = view.getUint32(off + 4, true);
    const tick = view.getUint32(off + 8, true);
    const createdAt = view.getFloat64(off + 12, true);
    const reasonLen = view.getUint16(off + 20, true);
    off += 22;
    if (
      reasonLen > NET_TUNING.maxSafeSpotReasonBytes ||
      off + reasonLen > bytes.byteLength
    ) {
      throw new RangeError(`Invalid catch-up safeSpot reasonLen: ${reasonLen}`);
    }
    const reason = UTF8_DECODER.decode(bytes.subarray(off, off + reasonLen));
    off += reasonLen;
    safeSpots.push({
      id,
      branchId: spotBranchId,
      tick,
      reason,
      createdAt,
    });
  }

  let rewindProposal: RoomCatchupRewindProposal | null = null;
  let pendingCommands: SwarmCommand[] = [];
  let spectatorCount = 0;
  let players: RoomPlayerProfile[] = [];

  if (version >= CATCHUP_BUNDLE_VERSION) {
    if (off + 1 > bytes.byteLength) {
      throw new RangeError('Truncated catch-up rewindProposal flag');
    }
    const hasRewindProp = bytes[off] ?? 0;
    off += 1;
    if (hasRewindProp !== 0 && hasRewindProp !== 1) {
      throw new RangeError(`Invalid catch-up hasRewindProposal flag: ${hasRewindProp}`);
    }
    if (hasRewindProp === 1) {
      if (off + 14 > bytes.byteLength) {
        throw new RangeError('Truncated catch-up rewindProposal block');
      }
      const proposerSlot = bytes[off] ?? 0;
      assertByteRange(
        proposerSlot,
        1,
        MAX_PLAYER_COUNT,
        'catchup.rewindProposal.proposerSlot',
      );
      const votesRequired = bytes[off + 1] ?? 0;
      assertByteRange(
        votesRequired,
        1,
        MAX_PLAYER_COUNT,
        'catchup.rewindProposal.votesRequired',
      );
      const votedMask = bytes[off + 2] ?? 0;
      const declinedMask = bytes[off + 3] ?? 0;
      const rawPropFlags = bytes[off + 4] ?? 0;
      if ((rawPropFlags & 0xf0) !== 0 || (bytes[off + 5] ?? 0) !== 0) {
        throw new RangeError(
          `Invalid catch-up rewindProposal flags/reserved byte: ${rawPropFlags}`,
        );
      }
      const pause = decodePauseFlagCode(rawPropFlags & 0x03, 'catchup.rewindProposal');
      const reason = decodeRewindReasonCode(
        (rawPropFlags >>> 2) & 0x03,
        'catchup.rewindProposal',
      );
      const propBranchId = view.getUint32(off + 6, true);
      const targetTick = view.getUint32(off + 10, true);
      off += 14;
      rewindProposal = {
        proposerSlot,
        votesRequired,
        votedMask,
        declinedMask,
        ...(pause !== undefined ? { pause } : {}),
        ...(reason !== undefined ? { reason } : {}),
        branchId: propBranchId,
        targetTick,
      };
    }

    if (off + 4 > bytes.byteLength) {
      throw new RangeError('Truncated catch-up pendingCommands length');
    }
    const pendingBlobLen = view.getUint32(off, true);
    off += 4;
    if (
      pendingBlobLen > NET_TUNING.maxCommandPacketBytes ||
      off + pendingBlobLen > bytes.byteLength
    ) {
      throw new RangeError(
        `Invalid catch-up pendingCommands blobLen: ${pendingBlobLen}`,
      );
    }
    if (pendingBlobLen > 0) {
      pendingCommands = decodeTickCommands(
        bytes.subarray(off, off + pendingBlobLen),
        (currentTick + 1) >>> 0,
        config,
      );
      off += pendingBlobLen;
    }

    if (off + 2 > bytes.byteLength) {
      throw new RangeError('Truncated catch-up playerDirectory header');
    }
    spectatorCount = bytes[off] ?? 0;
    const playerEntryCount = bytes[off + 1] ?? 0;
    off += 2;
    const parsedDir = readPlayerDirectoryRecords(bytes, off, playerEntryCount);
    players = parsedDir.players;
    off = parsedDir.nextOffset;
  }

  if (off !== bytes.byteLength) {
    throw new RangeError(
      `Catch-up bundle has ${bytes.byteLength - off} trailing byte(s)`,
    );
  }

  return {
    simVersion,
    seed,
    config,
    branchId,
    currentTick,
    paused: rawPaused === 1,
    ...(pausedBySlot > 0 ? { pausedBySlot } : {}),
    matchStatus,
    snapshot,
    tickCommands,
    safeSpots,
    rewindProposal,
    pendingCommands,
    players,
    spectatorCount,
  };
}

export interface CatchupTickEntry {
  readonly tick: number;
  readonly commands: readonly SwarmCommand[];
}

/**
 * Expand persisted non-empty `tick_commands` rows `(> startAfterTick .. currentTick)`
 * into `RemoteTickEntry`-compatible items for `WorkerHost.initFromSnapshot` / `pushRemoteCatchup`,
 * appending a final empty sentinel at `bundle.currentTick` so trailing empty ticks step too.
 */
export function expandCatchupTickEntries(
  bundle: RoomCatchupBundle,
  startAfterTick: number,
): CatchupTickEntry[] {
  const entries: CatchupTickEntry[] = [];
  let lastTick = startAfterTick;

  for (let i = 0; i < bundle.tickCommands.length; i++) {
    const row = bundle.tickCommands[i];
    if (row === undefined) continue;
    if (row.tick <= startAfterTick || row.tick > bundle.currentTick) {
      continue;
    }
    const commands = decodeTickCommands(row.commandsBlob, row.tick, bundle.config);
    entries.push({ tick: row.tick, commands });
    if (row.tick > lastTick) {
      lastTick = row.tick;
    }
  }

  if (bundle.currentTick > lastTick) {
    entries.push({ tick: bundle.currentTick, commands: [] });
  }
  return entries;
}

// --- Strict Runtime JSON Parsers for HTTP Control Routes (Zero `as Type`) ---

export function parseJoinRoomRequest(raw: unknown): JoinRoomRequest {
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
  const presetId =
    typeof raw['presetId'] === 'number' && Number.isInteger(raw['presetId'])
      ? raw['presetId']
      : undefined;
  const mapLayoutId =
    typeof raw['mapLayoutId'] === 'number' && Number.isInteger(raw['mapLayoutId'])
      ? raw['mapLayoutId']
      : undefined;
  const playerCount =
    typeof raw['playerCount'] === 'number' && Number.isInteger(raw['playerCount'])
      ? raw['playerCount']
      : undefined;
  const allowDebugCommands =
    typeof raw['allowDebugCommands'] === 'boolean'
      ? raw['allowDebugCommands']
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
    ...(presetId !== undefined ? { presetId } : {}),
    ...(mapLayoutId !== undefined ? { mapLayoutId } : {}),
    ...(playerCount !== undefined ? { playerCount } : {}),
    ...(allowDebugCommands !== undefined ? { allowDebugCommands } : {}),
    ...(spectator !== undefined ? { spectator } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
  };
}

export function parseJoinRoomResponse(raw: unknown): JoinRoomResponse {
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
    matchStatus: decodeMatchStatusChecked(matchStatus),
  };
}
