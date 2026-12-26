import { firstDivergingDigestSlot } from '../sim/hash.ts';
import { MAX_LENGTH_PREFIXED_CONFIG_BYTES } from '../sim/replayCodec.ts';
import type { CommandPacket } from '../sim/replayCodec.ts';
import { DEFAULT_TICK_HZ, validateTickHz } from '../sim/types.ts';
import type { BaseSimCommand, StateDigest } from '../sim/types.ts';

export const DEFAULT_WS_KEEPALIVE_PING = 'ls:ping' as const;
export const DEFAULT_WS_KEEPALIVE_PONG = 'ls:pong' as const;
export const DEFAULT_WS_SUBPROTOCOL = 'lockstep.v1' as const;
export const WS_TOKEN_PROTOCOL_PREFIX = 'token.' as const;
export const CLOSE_REASON_SUPERSEDED = 'Superseded by reconnect' as const;

export const LOCKSTEP_MATCH_ACTIVE = 0 as const;
export const MAX_SUPPORTED_PLAYERS = 8 as const;
export const MAX_ROOM_ID_LEN = 32 as const;
export const MAX_DISPLAY_NAME_LEN = 32 as const;
export const MAX_DISPLAY_NAME_BYTES = 128 as const;
export const MAX_CONFIG_WIRE_BYTES = MAX_LENGTH_PREFIXED_CONFIG_BYTES;
export const MAX_RTC_SIGNAL_BYTES = 8192 as const;

export const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/;

export const DEFAULT_DIGEST_SLOT_LABELS = [
  'slot0',
  'slot1',
  'slot2',
  'slot3',
  'slot4',
] as const;

export type DefaultDigestSlotLabel = (typeof DEFAULT_DIGEST_SLOT_LABELS)[number];
export type DigestSlotLabelsTuple<TSlotLabel extends string = DefaultDigestSlotLabel> =
  readonly [TSlotLabel, TSlotLabel, TSlotLabel, TSlotLabel, TSlotLabel];
export type DigestSubsystemName<TSlotLabel extends string = DefaultDigestSlotLabel> =
  | TSlotLabel
  | 'root';

export const NET_TUNING = {
  jitterBufferTicks: 2,
  pendingOverlayTtlTicks: 18,
  heartbeatIntervalTicks: 40,
  snapshotUploadIntervalTicks: 300,
  metaPersistIntervalTicks: 200,
  maxRetainedSnapshots: 6,
  maxSafeSpots: 32,
  maxCommandPacketBytes: 65536,
  maxSnapshotBytes: 4 * 1024 * 1024,
  maxChunkedSnapshotBytes: 16 * 1024 * 1024,
  snapshotUploadChunkBytes: 512 * 1024,
  maxSnapshotUploadChunks: 64,
  maxErrorMessageBytes: 256,
  maxSafeSpotReasonBytes: 128,
} as const;

export interface LockstepTickIntervals {
  readonly heartbeatIntervalTicks: number;
  readonly metaPersistIntervalTicks: number;
  readonly snapshotUploadIntervalTicks: number;
}

/**
 * Compute `tickHz`-scaled lockstep intervals preserving `40` (`2 s`), `200` (`10 s`),
 * and `300` (`15 s`) ticks at `20 Hz` across `20..60 Hz` simulations.
 */
export function resolveLockstepTickIntervals(
  tickHz: number = DEFAULT_TICK_HZ,
): LockstepTickIntervals {
  const hz = validateTickHz(tickHz);
  return {
    heartbeatIntervalTicks: hz * 2,
    metaPersistIntervalTicks: hz * 10,
    snapshotUploadIntervalTicks: hz * 15,
  };
}

export const WS_C2S_COMMANDS = 0x01 as const;
export const WS_C2S_HEARTBEAT = 0x02 as const;
export const WS_C2S_SNAPSHOT_UPLOAD = 0x03 as const;
export const WS_C2S_PAUSE = 0x04 as const;
export const WS_C2S_REWIND_VOTE = 0x05 as const;
export const WS_C2S_REWIND_CANCEL = 0x07 as const;
export const WS_C2S_DISMISS_SAFE_SPOT = 0x08 as const;
export const WS_C2S_SNAPSHOT_UPLOAD_LZ4 = 0x09 as const;
export const WS_C2S_SNAPSHOT_UPLOAD_CHUNK = 0x0a as const;
export const WS_C2S_LOBBY_READY = 0x0b as const;
export const WS_C2S_LOBBY_CONFIG = 0x0c as const;
export const WS_C2S_LOBBY_START = 0x0d as const;
export const WS_C2S_RETURN_TO_LOBBY = 0x0e as const;
export const WS_C2S_CLOCK_PING = 0x0f as const;
export const WS_C2S_RTC_SIGNAL = 0x10 as const;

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
export const WS_S2C_SAFE_SPOT_DISMISSED = 0x1e as const;
export const WS_S2C_ROOM_RESET = 0x1f as const;
export const WS_S2C_LOBBY_STATE = 0x20 as const;
export const WS_S2C_LOBBY_CONFIG = 0x21 as const;
export const WS_S2C_CLOCK_PONG = 0x22 as const;
export const WS_S2C_RTC_SIGNAL = 0x23 as const;

export const WS_ERR_BAD_FRAME = 1 as const;
export const WS_ERR_UNAUTHORIZED = 2 as const;
export const WS_ERR_DISALLOWED_CMD = 3 as const;
export const WS_ERR_INVALID_SNAPSHOT = 4 as const;
export const WS_ERR_INVALID_REWIND = 5 as const;
export const WS_ERR_INVALID_LOBBY = 6 as const;

export type RoomRole = 'host' | 'guest' | 'spectator';
export type RewindProposalReason = 'manual' | 'safe_spot' | 'desync';
export type RtcSignalKind = 'ready' | 'offer' | 'answer' | 'ice' | 'bye';
export type SnapshotCompression = 'none' | 'lz4';

export interface EncodeClientSnapshotUploadOptions {
  /** Opt-in snapshot wire compression (`'none'` default; `'lz4'` uses `WS_C2S_SNAPSHOT_UPLOAD_LZ4` when smaller, else raw). */
  readonly compression?: SnapshotCompression;
}

export interface EncodeClientSnapshotUploadChunkOptions {
  /** Opt-in snapshot wire compression (`'none'` default; `'lz4'` compresses the assembled wire stream when smaller). */
  readonly compression?: SnapshotCompression;
  /** Maximum payload bytes per chunk frame (`1,024..NET_TUNING.snapshotUploadChunkBytes`, default `512 KiB`). */
  readonly chunkBytes?: number;
  /** Maximum permitted raw snapshot size (`1..NET_TUNING.maxChunkedSnapshotBytes`, default `16 MiB`). */
  readonly maxSnapshotBytes?: number;
}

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

/** Shared UTF-8 codecs for sibling protocol modules (not re-exported on public barrel; typed structurally for pure ES2022 `.d.ts` consumers). */
export const UTF8_ENCODER: { encode(input?: string): Uint8Array } =
  new TextEncoder();
export const UTF8_DECODER: { decode(input?: Uint8Array): string } =
  new TextDecoder('utf-8', { fatal: true });

/**
 * Encode `text` as UTF-8 and truncate to at most `maxBytes` on a clean codepoint
 * boundary so `TextDecoder('utf-8', { fatal: true })` never encounters a split sequence.
 */
export function encodeTruncatedUtf8(text: string, maxBytes: number): Uint8Array {
  if (maxBytes <= 0) {
    return new Uint8Array(0);
  }
  const full = UTF8_ENCODER.encode(text);
  if (full.byteLength <= maxBytes) {
    return full;
  }
  let end = maxBytes;
  while (end > 0 && ((full[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return full.subarray(0, end);
}

export interface ClientHeartbeatPayload<TMatchStatus extends number = number> {
  readonly branchId: number;
  readonly tick: number;
  readonly matchStatus: TMatchStatus;
  readonly hashes: StateDigest;
  /** Optional 32-byte canonical `sha256(SimModule.serialize())` snapshot body corroboration digest. */
  readonly snapshotSha256?: Uint8Array;
}

export interface ClientSnapshotUploadPayload {
  readonly branchId: number;
  readonly tick: number;
  readonly rootHash: number;
  readonly stateBlob: Uint8Array;
}

export interface ClientSnapshotUploadChunkPayload {
  readonly branchId: number;
  readonly tick: number;
  readonly rootHash: number;
  readonly compression: SnapshotCompression;
  readonly totalRawBytes: number;
  readonly totalWireBytes: number;
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly chunkData: Uint8Array;
}

export interface ClientLobbyConfigPayload<TConfig> {
  readonly branchId: number;
  readonly seed: number;
  readonly config: TConfig;
}

export interface ClientClockPingPayload {
  readonly branchId: number;
  readonly seq: number;
  /** Truncated unsigned 32-bit monotonic client timestamp in milliseconds. */
  readonly clientSendMs: number;
}

export interface ClientRtcSignalPayload {
  readonly branchId: number;
  readonly toSlot: number;
  readonly signalKind: RtcSignalKind;
  readonly payload: Uint8Array;
}

export type CoreClientWsFrame<
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
  TConfig = unknown,
> =
  | {
      readonly type: 'commands';
      readonly packet: CommandPacket<TCmd>;
    }
  | ({
      readonly type: 'heartbeat';
    } & ClientHeartbeatPayload<TMatchStatus>)
  | ({
      readonly type: 'snapshotUpload';
    } & ClientSnapshotUploadPayload)
  | ({
      readonly type: 'snapshotUploadChunk';
    } & ClientSnapshotUploadChunkPayload)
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
      readonly type: 'rewindCancel';
      readonly branchId: number;
    }
  | {
      readonly type: 'dismissSafeSpot';
      readonly branchId: number;
      readonly safeSpotId: number;
    }
  | {
      readonly type: 'lobbyReady';
      readonly branchId: number;
      readonly ready: boolean;
    }
  | ({
      readonly type: 'lobbyConfig';
    } & ClientLobbyConfigPayload<TConfig>)
  | {
      readonly type: 'lobbyStart';
      readonly branchId: number;
    }
  | {
      readonly type: 'returnToLobby';
      readonly branchId: number;
    }
  | ({
      readonly type: 'clockPing';
    } & ClientClockPingPayload)
  | ({
      readonly type: 'rtcSignal';
    } & ClientRtcSignalPayload);

export type TaggedClientWsFrame<
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TConfig = unknown,
> =
  | {
      readonly kind: 'core';
      readonly frame: CoreClientWsFrame<TCmd, TMatchStatus, TConfig>;
    }
  | {
      readonly kind: 'custom';
      readonly opcode: number;
      readonly frame: TCustomC2S;
    };

export interface RoomPlayerProfile {
  readonly slot: number;
  readonly role: 'host' | 'guest';
  readonly displayName: string;
  readonly connected: boolean;
}

export interface ServerWelcomePayload<
  TConfig,
  TMatchStatus extends number = number,
> {
  readonly slot: number;
  readonly role: RoomRole;
  readonly paused: boolean;
  readonly pausedBySlot?: number;
  readonly matchStatus: TMatchStatus;
  readonly connectedMask: number;
  readonly uploaderSlot: number;
  readonly seed: number;
  readonly branchId: number;
  readonly currentTick: number;
  readonly config: TConfig;
}

export interface ServerPauseStatePayload<TMatchStatus extends number = number> {
  readonly paused: boolean;
  readonly matchStatus: TMatchStatus;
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

export interface ServerDesyncAlertPayload<
  TSlotLabel extends string = DefaultDigestSlotLabel,
> {
  readonly slotA: number;
  readonly slotB: number;
  readonly subsystem: DigestSubsystemName<TSlotLabel>;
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

export interface ServerPendingCommandsPayload<TCmd extends BaseSimCommand> {
  readonly branchId: number;
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export interface ServerSafeSpotDismissedPayload {
  readonly branchId: number;
  readonly safeSpotId: number;
}

export interface ServerRoomResetPayload<TConfig> {
  readonly actorSlot: number;
  readonly paused: boolean;
  readonly seed: number;
  readonly branchId: number;
  readonly config: TConfig;
}

export interface ServerLobbyStatePayload {
  readonly branchId: number;
  readonly inLobby: boolean;
  readonly readyMask: number;
  readonly countdownMs: number;
}

export interface ServerLobbyConfigPayload<TConfig> {
  readonly actorSlot: number;
  readonly branchId: number;
  readonly seed: number;
  readonly config: TConfig;
}

export interface ServerClockPongPayload {
  readonly branchId: number;
  readonly seq: number;
  /** Echoed client timestamp in milliseconds (`u32`). */
  readonly clientSendMs: number;
  /** Authoritative server tick when the pong was generated. */
  readonly serverTick: number;
}

export interface ServerRtcSignalPayload {
  readonly branchId: number;
  readonly fromSlot: number;
  readonly signalKind: RtcSignalKind;
  readonly payload: Uint8Array;
}

export type CoreServerWsFrame<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> =
  | {
      readonly type: 'tick';
      readonly branchId: number;
      readonly tick: number;
      readonly commands: readonly TCmd[];
    }
  | ({
      readonly type: 'welcome';
    } & ServerWelcomePayload<TConfig, TMatchStatus>)
  | ({
      readonly type: 'pauseState';
    } & ServerPauseStatePayload<TMatchStatus>)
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
    } & ServerDesyncAlertPayload<TSlotLabel>)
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
    } & ServerPendingCommandsPayload<TCmd>)
  | ({
      readonly type: 'safeSpotDismissed';
    } & ServerSafeSpotDismissedPayload)
  | ({
      readonly type: 'roomReset';
    } & ServerRoomResetPayload<TConfig>)
  | ({
      readonly type: 'lobbyState';
    } & ServerLobbyStatePayload)
  | ({
      readonly type: 'lobbyConfig';
    } & ServerLobbyConfigPayload<TConfig>)
  | ({
      readonly type: 'clockPong';
    } & ServerClockPongPayload)
  | ({
      readonly type: 'rtcSignal';
    } & ServerRtcSignalPayload);

export type TaggedServerWsFrame<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomS2C = never,
> =
  | {
      readonly kind: 'core';
      readonly frame: CoreServerWsFrame<TConfig, TCmd, TSlotLabel, TMatchStatus>;
    }
  | {
      readonly kind: 'custom';
      readonly opcode: number;
      readonly frame: TCustomS2C;
    };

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

export interface RoomCatchupBundle<
  TConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
> {
  readonly simVersion: string;
  readonly seed: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly pausedBySlot?: number;
  readonly matchStatus: TMatchStatus;
  readonly snapshot: RoomSnapshotRecord | null;
  readonly tickCommands: readonly RoomTickCommandRow[];
  readonly safeSpots: readonly RoomSafeSpotRecord[];
  readonly rewindProposal?: RoomCatchupRewindProposal | null;
  readonly pendingCommands?: readonly TCmd[];
  readonly players?: readonly RoomPlayerProfile[];
  readonly spectatorCount?: number;
}

export interface CatchupTickEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export interface BaseJoinRoomRequest {
  readonly sessionToken?: string;
  readonly seed?: number;
  readonly playerCount?: number;
  readonly spectator?: boolean;
  readonly displayName?: string;
  readonly waitingRoom?: boolean;
}

export interface JoinRoomResponse<TMatchStatus extends number = number> {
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
  readonly matchStatus: TMatchStatus;
  readonly inLobby?: boolean;
  /** Optional server-advertised snapshot upload compression modes (e.g. `['lz4']`; absent on older servers). */
  readonly snapshotUploadCompressions?: readonly SnapshotCompression[];
  /** Optional server-advertised max raw snapshot bytes (absent on older servers -> `NET_TUNING.maxSnapshotBytes`). */
  readonly maxSnapshotBytes?: number;
  /** Optional server-advertised chunked WS upload payload chunk size in bytes (absent on older servers -> single-frame upload only). */
  readonly snapshotUploadChunkBytes?: number;
}

export interface RoomDesyncRecord<
  TSlotLabel extends string = DefaultDigestSlotLabel,
> {
  readonly branchId: number;
  readonly tick: number;
  readonly slotA: number;
  readonly slotB: number;
  readonly subsystem: DigestSubsystemName<TSlotLabel>;
  readonly hashesA: StateDigest;
  readonly hashesB: StateDigest;
}

export interface RoomBugBundle<
  TSlotLabel extends string = DefaultDigestSlotLabel,
> {
  readonly roomId: string;
  readonly simVersion: string;
  readonly seed: number;
  readonly configHex: string;
  readonly branchId: number;
  readonly currentTick: number;
  readonly replayStreamHex: string;
  readonly desync: RoomDesyncRecord<TSlotLabel> | null;
  readonly safeSpots: readonly RoomSafeSpotRecord[];
}

export function isU8MatchStatus(raw: number): raw is number {
  return Number.isInteger(raw) && raw >= 0 && raw <= 255;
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
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): { readonly encodedNames: readonly Uint8Array[]; readonly byteLength: number } {
  if (players.length > maxPlayers) {
    throw new RangeError(`Too many player directory entries: ${players.length}`);
  }
  const encodedNames: Uint8Array[] = [];
  let byteLength = 0;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (p === undefined) {
      throw new RangeError(`Undefined player profile at index ${i}`);
    }
    assertByteRange(p.slot, 1, maxPlayers, 'playerProfile.slot');
    const cleanName = sanitizeDisplayName(p.displayName) ?? formatDefaultPlayerName(p.slot);
    const nameBytes = encodeTruncatedUtf8(cleanName, MAX_DISPLAY_NAME_BYTES);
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
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): { readonly players: RoomPlayerProfile[]; readonly nextOffset: number } {
  if (count > maxPlayers) {
    throw new RangeError(`Invalid playerDirectory count: ${count}`);
  }
  const players: RoomPlayerProfile[] = [];
  let off = startOffset;
  for (let i = 0; i < count; i++) {
    if (off + 3 > bytes.byteLength) {
      throw new RangeError('Truncated playerDirectory entry header');
    }
    const slot = bytes[off] ?? 0;
    assertByteRange(slot, 1, maxPlayers, 'playerProfile.slot');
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

export function buildClientWsProtocols(
  sessionToken: string,
  subprotocol: string = DEFAULT_WS_SUBPROTOCOL,
): string[] {
  const normalized = sessionToken.toLowerCase();
  if (!HEX_TOKEN_RE.test(normalized)) {
    throw new RangeError('Invalid WebSocket session token format');
  }
  return [subprotocol, `${WS_TOKEN_PROTOCOL_PREFIX}${normalized}`];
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

export function getDigestHashForSlotLabel<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  digest: StateDigest,
  subsystem: DigestSubsystemName<TSlotLabel>,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): number {
  if (subsystem === 'root') {
    return digest.root >>> 0;
  }
  for (let i = 0; i < 5; i++) {
    if (slotLabels[i] === subsystem) {
      return (digest.slots[i] ?? 0) >>> 0;
    }
  }
  return digest.root >>> 0;
}

export function findFirstDivergingSlot<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  a: StateDigest,
  b: StateDigest,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): {
  readonly name: DigestSubsystemName<TSlotLabel>;
  readonly code: number;
  readonly hashA: number;
  readonly hashB: number;
} | null {
  const diff = firstDivergingDigestSlot(a, b);
  if (diff === null) {
    return null;
  }
  if (diff === 'root') {
    return {
      name: 'root',
      code: 6,
      hashA: a.root >>> 0,
      hashB: b.root >>> 0,
    };
  }
  const name = slotLabels[diff];
  return {
    name,
    code: diff + 1,
    hashA: a.slots[diff] >>> 0,
    hashB: b.slots[diff] >>> 0,
  };
}
