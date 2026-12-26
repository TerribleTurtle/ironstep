import { decodeVarintU32, encodeVarintU32 } from '../sim/replayCodec.ts';
import type { CommandPacket } from '../sim/replayCodec.ts';
import type { BaseSimCommand } from '../sim/types.ts';
import {
  lz4CompressBlock,
  lz4DecompressBlock,
  lz4MaxCompressedSize,
} from './lz4Block.ts';
import { SNAPSHOT_SHA256_BYTES } from './sha256.ts';
import {
  MAX_CONFIG_WIRE_BYTES,
  MAX_RTC_SIGNAL_BYTES,
  MAX_SUPPORTED_PLAYERS,
  NET_TUNING,
  UTF8_DECODER,
  WS_C2S_CLOCK_PING,
  WS_C2S_COMMANDS,
  WS_C2S_DISMISS_SAFE_SPOT,
  WS_C2S_HEARTBEAT,
  WS_C2S_LOBBY_CONFIG,
  WS_C2S_LOBBY_READY,
  WS_C2S_LOBBY_START,
  WS_C2S_PAUSE,
  WS_C2S_RETURN_TO_LOBBY,
  WS_C2S_REWIND_CANCEL,
  WS_C2S_REWIND_VOTE,
  WS_C2S_RTC_SIGNAL,
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_S2C_CLOCK_PONG,
  WS_S2C_DESYNC_ALERT,
  WS_S2C_ERROR,
  WS_S2C_HASH_CHECK,
  WS_S2C_LOBBY_CONFIG,
  WS_S2C_LOBBY_STATE,
  WS_S2C_PAUSE_STATE,
  WS_S2C_PEER_ROSTER,
  WS_S2C_PENDING_COMMANDS,
  WS_S2C_PLAYER_DIRECTORY,
  WS_S2C_REMOTE_BRANCH,
  WS_S2C_REWIND_PROPOSAL,
  WS_S2C_ROOM_RESET,
  WS_S2C_RTC_SIGNAL,
  WS_S2C_SAFE_SPOT,
  WS_S2C_SAFE_SPOT_DISMISSED,
  WS_S2C_TICK,
  WS_S2C_WELCOME,
  assertByteRange,
  assertU32,
  decodePauseFlagCode,
  decodeRewindReasonCode,
  encodePauseFlagCode,
  encodePlayerDirectoryRecords,
  encodeRewindReasonCode,
  encodeTruncatedUtf8,
  isU8MatchStatus,
  readPlayerDirectoryRecords,
  writePlayerDirectoryRecords,
} from './types.ts';
import type {
  ClientClockPingPayload,
  ClientHeartbeatPayload,
  ClientLobbyConfigPayload,
  ClientRtcSignalPayload,
  ClientSnapshotUploadChunkPayload,
  ClientSnapshotUploadPayload,
  CoreClientWsFrame,
  CoreServerWsFrame,
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  DigestSubsystemName,
  EncodeClientSnapshotUploadChunkOptions,
  EncodeClientSnapshotUploadOptions,
  RewindProposalReason,
  RoomRole,
  RtcSignalKind,
  ServerClockPongPayload,
  ServerDesyncAlertPayload,
  ServerLobbyConfigPayload,
  ServerLobbyStatePayload,
  ServerPauseStatePayload,
  ServerPeerRosterPayload,
  ServerPendingCommandsPayload,
  ServerPlayerDirectoryPayload,
  ServerRemoteBranchPayload,
  ServerRewindProposalPayload,
  ServerRoomResetPayload,
  ServerRtcSignalPayload,
  ServerSafeSpotDismissedPayload,
  ServerSafeSpotPayload,
  ServerWelcomePayload,
  TaggedClientWsFrame,
  TaggedServerWsFrame,
} from './types.ts';

const ROLE_CODE_HOST = 1 as const;
const ROLE_CODE_GUEST = 2 as const;
const ROLE_CODE_SPECTATOR = 3 as const;

const RTC_SIGNAL_CODE_READY = 1 as const;
const RTC_SIGNAL_CODE_OFFER = 2 as const;
const RTC_SIGNAL_CODE_ANSWER = 3 as const;
const RTC_SIGNAL_CODE_ICE = 4 as const;
const RTC_SIGNAL_CODE_BYE = 5 as const;

const REWIND_PROPOSAL_FLAG_CANCELLED = 0x10 as const;
const REWIND_PROPOSAL_FLAG_HAS_DECLINED = 0x20 as const;
const REWIND_PROPOSAL_RESERVED_MASK = 0xc0 as const;

export const SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES = 26 as const;
const SNAPSHOT_CHUNK_FLAG_LZ4 = 0x01 as const;
const SNAPSHOT_CHUNK_RESERVED_MASK = 0xfe as const;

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

function encodeRtcSignalKindCode(kind: RtcSignalKind): number {
  switch (kind) {
    case 'ready':
      return RTC_SIGNAL_CODE_READY;
    case 'offer':
      return RTC_SIGNAL_CODE_OFFER;
    case 'answer':
      return RTC_SIGNAL_CODE_ANSWER;
    case 'ice':
      return RTC_SIGNAL_CODE_ICE;
    case 'bye':
      return RTC_SIGNAL_CODE_BYE;
  }
}

function decodeRtcSignalKindCode(code: number): RtcSignalKind {
  switch (code) {
    case RTC_SIGNAL_CODE_READY:
      return 'ready';
    case RTC_SIGNAL_CODE_OFFER:
      return 'offer';
    case RTC_SIGNAL_CODE_ANSWER:
      return 'answer';
    case RTC_SIGNAL_CODE_ICE:
      return 'ice';
    case RTC_SIGNAL_CODE_BYE:
      return 'bye';
    default:
      throw new RangeError(`Invalid wire rtcSignal kind code: ${code}`);
  }
}

export function encodeSubsystemSlotCode<TSlotLabel extends string>(
  subsystem: DigestSubsystemName<TSlotLabel>,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): number {
  if (subsystem === 'root') {
    return 6;
  }
  for (let i = 0; i < 5; i++) {
    if (slotLabels[i] === subsystem) {
      return i + 1;
    }
  }
  throw new RangeError(`Unknown desync subsystem label: ${subsystem}`);
}

export function decodeSubsystemSlotCode<TSlotLabel extends string>(
  code: number,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): DigestSubsystemName<TSlotLabel> {
  if (code === 6) {
    return 'root';
  }
  if (code >= 1 && code <= 5) {
    const label = slotLabels[code - 1];
    if (label !== undefined) {
      return label;
    }
  }
  throw new RangeError(`Invalid desync subsystem code: ${code}`);
}

// --- Stateless Core Client -> Server Frame Encoders ---

export function encodeClientHeartbeatFrame(
  hb: ClientHeartbeatPayload<number>,
  isValidMatchStatus: (raw: number) => boolean = isU8MatchStatus,
): Uint8Array {
  assertU32(hb.branchId, 'heartbeat.branchId');
  assertU32(hb.tick, 'heartbeat.tick');
  if (!isValidMatchStatus(hb.matchStatus)) {
    throw new RangeError(`Invalid wire matchStatus: ${hb.matchStatus}`);
  }
  const snapSha = hb.snapshotSha256;
  if (snapSha !== undefined && snapSha.byteLength !== SNAPSHOT_SHA256_BYTES) {
    throw new RangeError(
      `Invalid heartbeat.snapshotSha256 byteLength: ${snapSha.byteLength} (expected ${SNAPSHOT_SHA256_BYTES})`,
    );
  }

  const out = new Uint8Array(snapSha !== undefined ? 34 + SNAPSHOT_SHA256_BYTES : 34);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_HEARTBEAT;
  out[1] = hb.matchStatus & 0xff;
  view.setUint32(2, hb.branchId >>> 0, true);
  view.setUint32(6, hb.tick >>> 0, true);
  view.setUint32(10, hb.hashes.root >>> 0, true);
  view.setUint32(14, hb.hashes.slots[0] >>> 0, true);
  view.setUint32(18, hb.hashes.slots[1] >>> 0, true);
  view.setUint32(22, hb.hashes.slots[2] >>> 0, true);
  view.setUint32(26, hb.hashes.slots[3] >>> 0, true);
  view.setUint32(30, hb.hashes.slots[4] >>> 0, true);
  if (snapSha !== undefined) {
    out.set(snapSha, 34);
  }
  return out;
}

export function encodeClientSnapshotUploadFrame(
  upload: ClientSnapshotUploadPayload,
  options?: EncodeClientSnapshotUploadOptions,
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

  if (options?.compression === 'lz4') {
    const compressed = lz4CompressBlock(upload.stateBlob);
    if (compressed.byteLength + 4 < upload.stateBlob.byteLength) {
      const out = new Uint8Array(17 + compressed.byteLength);
      const view = new DataView(out.buffer);
      out[0] = WS_C2S_SNAPSHOT_UPLOAD_LZ4;
      view.setUint32(1, upload.branchId >>> 0, true);
      view.setUint32(5, upload.tick >>> 0, true);
      view.setUint32(9, upload.rootHash >>> 0, true);
      view.setUint32(13, upload.stateBlob.byteLength >>> 0, true);
      out.set(compressed, 17);
      return out;
    }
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

export function encodeClientSnapshotUploadChunkFrames(
  upload: ClientSnapshotUploadPayload,
  options?: EncodeClientSnapshotUploadChunkOptions,
): Uint8Array[] {
  assertU32(upload.branchId, 'snapshotUploadChunk.branchId');
  assertU32(upload.tick, 'snapshotUploadChunk.tick');
  assertU32(upload.rootHash, 'snapshotUploadChunk.rootHash');

  const maxSnapshotBytes =
    options?.maxSnapshotBytes ?? NET_TUNING.maxChunkedSnapshotBytes;
  if (
    !Number.isInteger(maxSnapshotBytes) ||
    maxSnapshotBytes < 1 ||
    maxSnapshotBytes > NET_TUNING.maxChunkedSnapshotBytes
  ) {
    throw new RangeError(
      `Invalid snapshotUploadChunk maxSnapshotBytes: ${maxSnapshotBytes}`,
    );
  }
  const chunkBytes = options?.chunkBytes ?? NET_TUNING.snapshotUploadChunkBytes;
  if (
    !Number.isInteger(chunkBytes) ||
    chunkBytes < 1024 ||
    chunkBytes > NET_TUNING.snapshotUploadChunkBytes
  ) {
    throw new RangeError(
      `Invalid snapshotUploadChunk chunkBytes: ${chunkBytes}`,
    );
  }

  const totalRawBytes = upload.stateBlob.byteLength;
  if (totalRawBytes === 0 || totalRawBytes > maxSnapshotBytes) {
    throw new RangeError(
      `Invalid snapshotUploadChunk raw byteLength: ${totalRawBytes}`,
    );
  }

  let flags = 0;
  let wireBytes: Uint8Array = upload.stateBlob;
  if (options?.compression === 'lz4') {
    const compressed = lz4CompressBlock(upload.stateBlob);
    if (compressed.byteLength < totalRawBytes) {
      flags = SNAPSHOT_CHUNK_FLAG_LZ4;
      wireBytes = compressed;
    }
  }

  const totalWireBytes = wireBytes.byteLength;
  const chunkCount = Math.ceil(totalWireBytes / chunkBytes);
  if (chunkCount < 1 || chunkCount > NET_TUNING.maxSnapshotUploadChunks) {
    throw new RangeError(
      `Invalid snapshotUploadChunk chunkCount: ${chunkCount} (max ${NET_TUNING.maxSnapshotUploadChunks})`,
    );
  }

  const frames: Uint8Array[] = [];
  for (let idx = 0; idx < chunkCount; idx += 1) {
    const start = idx * chunkBytes;
    const end = Math.min(totalWireBytes, start + chunkBytes);
    const slice = wireBytes.subarray(start, end);
    const out = new Uint8Array(SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES + slice.byteLength);
    const view = new DataView(out.buffer);
    out[0] = WS_C2S_SNAPSHOT_UPLOAD_CHUNK;
    out[1] = flags;
    view.setUint32(2, upload.branchId >>> 0, true);
    view.setUint32(6, upload.tick >>> 0, true);
    view.setUint32(10, upload.rootHash >>> 0, true);
    view.setUint32(14, totalRawBytes >>> 0, true);
    view.setUint32(18, totalWireBytes >>> 0, true);
    view.setUint16(22, idx, true);
    view.setUint16(24, chunkCount, true);
    out.set(slice, SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES);
    frames.push(out);
  }
  return frames;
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

export function encodeClientLobbyReadyFrame(
  branchId: number,
  ready: boolean,
): Uint8Array {
  assertU32(branchId, 'lobbyReady.branchId');
  const out = new Uint8Array(6);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_LOBBY_READY;
  out[1] = ready ? 1 : 0;
  view.setUint32(2, branchId >>> 0, true);
  return out;
}

export function encodeClientLobbyStartFrame(branchId: number): Uint8Array {
  assertU32(branchId, 'lobbyStart.branchId');
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_LOBBY_START;
  view.setUint32(1, branchId >>> 0, true);
  return out;
}

export function encodeClientReturnToLobbyFrame(branchId: number): Uint8Array {
  assertU32(branchId, 'returnToLobby.branchId');
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_RETURN_TO_LOBBY;
  view.setUint32(1, branchId >>> 0, true);
  return out;
}

export function encodeClientClockPingFrame(
  payload: ClientClockPingPayload,
): Uint8Array {
  assertU32(payload.branchId, 'clockPing.branchId');
  assertU32(payload.seq, 'clockPing.seq');
  assertU32(payload.clientSendMs, 'clockPing.clientSendMs');
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_CLOCK_PING;
  view.setUint32(1, payload.branchId >>> 0, true);
  view.setUint32(5, payload.seq >>> 0, true);
  view.setUint32(9, payload.clientSendMs >>> 0, true);
  return out;
}

export function encodeClientRtcSignalFrame(
  payload: ClientRtcSignalPayload,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Uint8Array {
  assertU32(payload.branchId, 'rtcSignal.branchId');
  assertByteRange(payload.toSlot, 1, maxPlayers, 'rtcSignal.toSlot');
  if (payload.payload.byteLength > MAX_RTC_SIGNAL_BYTES) {
    throw new RangeError(
      `Invalid rtcSignal payload byteLength: ${payload.payload.byteLength} (max ${MAX_RTC_SIGNAL_BYTES})`,
    );
  }
  const out = new Uint8Array(10 + payload.payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_RTC_SIGNAL;
  out[1] = payload.toSlot & 0xff;
  out[2] = encodeRtcSignalKindCode(payload.signalKind);
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint16(8, payload.payload.byteLength, true);
  out.set(payload.payload, 10);
  return out;
}

// --- Stateless Core Server -> Client Frame Encoders ---

export function encodeServerPauseStateFrame(
  payload: ServerPauseStatePayload<number>,
  isValidMatchStatus: (raw: number) => boolean = isU8MatchStatus,
): Uint8Array {
  assertU32(payload.branchId, 'pauseState.branchId');
  assertU32(payload.currentTick, 'pauseState.currentTick');
  if (!isValidMatchStatus(payload.matchStatus)) {
    throw new RangeError(`Invalid wire matchStatus: ${payload.matchStatus}`);
  }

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

export function encodeServerErrorFrame(errorCode: number, message: string): Uint8Array {
  const msgBytes = encodeTruncatedUtf8(
    message,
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

export function encodeServerPlayerDirectoryFrame(
  payload: ServerPlayerDirectoryPayload,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Uint8Array {
  assertU32(payload.branchId, 'playerDirectory.branchId');
  assertByteRange(payload.playerCount, 1, maxPlayers, 'playerDirectory.playerCount');
  assertByteRange(payload.spectatorCount, 0, 255, 'playerDirectory.spectatorCount');
  const { encodedNames, byteLength } = encodePlayerDirectoryRecords(
    payload.players,
    maxPlayers,
  );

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

export function encodeServerLobbyStateFrame(
  payload: ServerLobbyStatePayload,
): Uint8Array {
  assertU32(payload.branchId, 'lobbyState.branchId');
  assertByteRange(payload.readyMask, 0, 255, 'lobbyState.readyMask');
  assertU32(payload.countdownMs, 'lobbyState.countdownMs');
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_LOBBY_STATE;
  out[1] = payload.inLobby ? 1 : 0;
  out[2] = payload.readyMask & 0xff;
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.countdownMs >>> 0, true);
  return out;
}

export function encodeServerClockPongFrame(
  payload: ServerClockPongPayload,
): Uint8Array {
  assertU32(payload.branchId, 'clockPong.branchId');
  assertU32(payload.seq, 'clockPong.seq');
  assertU32(payload.clientSendMs, 'clockPong.clientSendMs');
  assertU32(payload.serverTick, 'clockPong.serverTick');
  const out = new Uint8Array(17);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_CLOCK_PONG;
  view.setUint32(1, payload.branchId >>> 0, true);
  view.setUint32(5, payload.seq >>> 0, true);
  view.setUint32(9, payload.clientSendMs >>> 0, true);
  view.setUint32(13, payload.serverTick >>> 0, true);
  return out;
}

export function encodeServerRtcSignalFrame(
  payload: ServerRtcSignalPayload,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Uint8Array {
  assertU32(payload.branchId, 'rtcSignal.branchId');
  assertByteRange(payload.fromSlot, 1, maxPlayers, 'rtcSignal.fromSlot');
  if (payload.payload.byteLength > MAX_RTC_SIGNAL_BYTES) {
    throw new RangeError(
      `Invalid rtcSignal payload byteLength: ${payload.payload.byteLength} (max ${MAX_RTC_SIGNAL_BYTES})`,
    );
  }
  const out = new Uint8Array(10 + payload.payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = WS_S2C_RTC_SIGNAL;
  out[1] = payload.fromSlot & 0xff;
  out[2] = encodeRtcSignalKindCode(payload.signalKind);
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint16(8, payload.payload.byteLength, true);
  out.set(payload.payload, 10);
  return out;
}

// --- Codec-Bound Frame Helpers (Length-Prefixed u16 configByteLength + Commands) ---

export interface WsFramesCodecDeps<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TCustomS2C = never,
> {
  readonly maxPlayers: number;
  readonly digestSlotLabels: DigestSlotLabelsTuple<TSlotLabel>;
  isValidMatchStatus(raw: number): raw is TMatchStatus;
  encodeConfig(config: TConfig): Uint8Array;
  decodeConfig(bytes: Uint8Array): TConfig;
  encodeCommandPacket(packet: CommandPacket<TCmd>, config?: TConfig): Uint8Array;
  decodeCommandPacket(bytes: Uint8Array, config?: TConfig): CommandPacket<TCmd>;
  encodeTickCommands(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeTickCommands(bytes: Uint8Array, tick: number, config?: TConfig): TCmd[];
  decodeCustomClientFrame?(
    opcode: number,
    bytes: Uint8Array,
    config?: TConfig,
  ): TCustomC2S | null;
  decodeCustomServerFrame?(
    opcode: number,
    bytes: Uint8Array,
    config?: TConfig,
  ): TCustomS2C | null;
}

function encodeServerTickFrameFromBlob(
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

export function createWsFrameCodecs<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TCustomS2C = never,
>(
  deps: WsFramesCodecDeps<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    TCustomS2C
  >,
) {
  function assertMatchStatus(raw: number): TMatchStatus {
    if (!deps.isValidMatchStatus(raw)) {
      throw new RangeError(`Invalid wire matchStatus: ${raw}`);
    }
    return raw;
  }

  return {
    encodeClientCommandsFrame(
      packet: CommandPacket<TCmd>,
      config?: TConfig,
    ): Uint8Array {
      const payload = deps.encodeCommandPacket(packet, config);
      if (payload.byteLength + 1 > NET_TUNING.maxCommandPacketBytes) {
        throw new RangeError(
          `Command packet (${payload.byteLength + 1} B) exceeds maxCommandPacketBytes`,
        );
      }
      const out = new Uint8Array(1 + payload.byteLength);
      out[0] = WS_C2S_COMMANDS;
      out.set(payload, 1);
      return out;
    },

    encodeClientLobbyConfigFrame(
      payload: ClientLobbyConfigPayload<TConfig>,
    ): Uint8Array {
      assertU32(payload.branchId, 'lobbyConfig.branchId');
      assertU32(payload.seed, 'lobbyConfig.seed');
      const configBytes = deps.encodeConfig(payload.config);
      if (
        configBytes.byteLength === 0 ||
        configBytes.byteLength > MAX_CONFIG_WIRE_BYTES
      ) {
        throw new RangeError(
          `Invalid lobbyConfig configByteLength: ${configBytes.byteLength}`,
        );
      }
      const out = new Uint8Array(11 + configBytes.byteLength);
      const view = new DataView(out.buffer);
      out[0] = WS_C2S_LOBBY_CONFIG;
      view.setUint32(1, payload.branchId >>> 0, true);
      view.setUint32(5, payload.seed >>> 0, true);
      view.setUint16(9, configBytes.byteLength, true);
      out.set(configBytes, 11);
      return out;
    },

    decodeClientWsFrameTagged(
      bytes: Uint8Array,
      config?: TConfig,
    ): TaggedClientWsFrame<TCmd, TMatchStatus, TCustomC2S, TConfig> {
      if (bytes.byteLength < 1) {
        throw new RangeError('Empty client binary frame');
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
          const packet = deps.decodeCommandPacket(bytes.subarray(1), config);
          return { kind: 'core', frame: { type: 'commands', packet } };
        }
        case WS_C2S_HEARTBEAT: {
          if (
            bytes.byteLength !== 34 &&
            bytes.byteLength !== 34 + SNAPSHOT_SHA256_BYTES
          ) {
            throw new RangeError(`Invalid heartbeat frame length: ${bytes.byteLength}`);
          }
          const matchStatus = assertMatchStatus(bytes[1] ?? 0);
          const hasSnapshotSha256 =
            bytes.byteLength === 34 + SNAPSHOT_SHA256_BYTES;
          return {
            kind: 'core',
            frame: {
              type: 'heartbeat',
              branchId: view.getUint32(2, true),
              tick: view.getUint32(6, true),
              matchStatus,
              hashes: {
                root: view.getUint32(10, true),
                slots: [
                  view.getUint32(14, true),
                  view.getUint32(18, true),
                  view.getUint32(22, true),
                  view.getUint32(26, true),
                  view.getUint32(30, true),
                ],
              },
              ...(hasSnapshotSha256
                ? { snapshotSha256: bytes.slice(34, 34 + SNAPSHOT_SHA256_BYTES) }
                : {}),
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
            kind: 'core',
            frame: {
              type: 'snapshotUpload',
              branchId: view.getUint32(1, true),
              tick: view.getUint32(5, true),
              rootHash: view.getUint32(9, true),
              stateBlob: bytes.slice(13),
            },
          };
        }
        case WS_C2S_SNAPSHOT_UPLOAD_LZ4: {
          if (bytes.byteLength <= 17) {
            throw new RangeError(
              `Invalid LZ4 snapshotUpload frame length: ${bytes.byteLength}`,
            );
          }
          const branchId = view.getUint32(1, true);
          const tick = view.getUint32(5, true);
          const rootHash = view.getUint32(9, true);
          const uncompressedLen = view.getUint32(13, true);
          if (
            uncompressedLen === 0 ||
            uncompressedLen > NET_TUNING.maxSnapshotBytes
          ) {
            throw new RangeError(
              `Invalid LZ4 snapshotUpload uncompressed length: ${uncompressedLen}`,
            );
          }
          const compressedLen = bytes.byteLength - 17;
          if (
            compressedLen > NET_TUNING.maxSnapshotBytes ||
            compressedLen > lz4MaxCompressedSize(uncompressedLen)
          ) {
            throw new RangeError(
              `Invalid LZ4 snapshotUpload compressed length: ${compressedLen}`,
            );
          }
          const stateBlob = lz4DecompressBlock(
            bytes.subarray(17),
            uncompressedLen,
            NET_TUNING.maxSnapshotBytes,
          );
          return {
            kind: 'core',
            frame: {
              type: 'snapshotUpload',
              branchId,
              tick,
              rootHash,
              stateBlob,
            },
          };
        }
        case WS_C2S_SNAPSHOT_UPLOAD_CHUNK: {
          if (bytes.byteLength <= SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES) {
            throw new RangeError(
              `Invalid snapshotUploadChunk frame length: ${bytes.byteLength}`,
            );
          }
          const flags = bytes[1] ?? 0;
          if ((flags & SNAPSHOT_CHUNK_RESERVED_MASK) !== 0) {
            throw new RangeError(
              `Invalid snapshotUploadChunk flags: 0x${flags.toString(16)}`,
            );
          }
          const compression =
            (flags & SNAPSHOT_CHUNK_FLAG_LZ4) !== 0 ? 'lz4' : 'none';
          const branchId = view.getUint32(2, true);
          const tick = view.getUint32(6, true);
          const rootHash = view.getUint32(10, true);
          const totalRawBytes = view.getUint32(14, true);
          const totalWireBytes = view.getUint32(18, true);
          const chunkIndex = view.getUint16(22, true);
          const chunkCount = view.getUint16(24, true);
          const chunkLen = bytes.byteLength - SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES;

          if (
            totalRawBytes === 0 ||
            totalRawBytes > NET_TUNING.maxChunkedSnapshotBytes
          ) {
            throw new RangeError(
              `Invalid snapshotUploadChunk totalRawBytes: ${totalRawBytes}`,
            );
          }
          if (
            totalWireBytes === 0 ||
            totalWireBytes > NET_TUNING.maxChunkedSnapshotBytes
          ) {
            throw new RangeError(
              `Invalid snapshotUploadChunk totalWireBytes: ${totalWireBytes}`,
            );
          }
          if (compression === 'none' && totalWireBytes !== totalRawBytes) {
            throw new RangeError(
              `Mismatched raw snapshotUploadChunk wire/raw lengths: ${totalWireBytes} != ${totalRawBytes}`,
            );
          }
          if (
            compression === 'lz4' &&
            totalWireBytes > lz4MaxCompressedSize(totalRawBytes)
          ) {
            throw new RangeError(
              `Invalid LZ4 snapshotUploadChunk totalWireBytes: ${totalWireBytes}`,
            );
          }
          if (
            chunkCount === 0 ||
            chunkCount > NET_TUNING.maxSnapshotUploadChunks ||
            chunkIndex >= chunkCount
          ) {
            throw new RangeError(
              `Invalid snapshotUploadChunk index/count: ${chunkIndex}/${chunkCount}`,
            );
          }
          if (
            chunkLen > NET_TUNING.snapshotUploadChunkBytes ||
            chunkLen > totalWireBytes
          ) {
            throw new RangeError(
              `Invalid snapshotUploadChunk payload length: ${chunkLen}`,
            );
          }

          const payload: ClientSnapshotUploadChunkPayload = {
            branchId,
            tick,
            rootHash,
            compression,
            totalRawBytes,
            totalWireBytes,
            chunkIndex,
            chunkCount,
            chunkData: bytes.slice(SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES),
          };
          return {
            kind: 'core',
            frame: {
              type: 'snapshotUploadChunk',
              ...payload,
            },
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
            kind: 'core',
            frame: {
              type: 'pause',
              branchId: view.getUint32(2, true),
              paused: rawFlag === 1,
            },
          };
        }
        case WS_C2S_REWIND_VOTE: {
          if (bytes.byteLength !== 10) {
            throw new RangeError(`Invalid rewindVote frame length: ${bytes.byteLength}`);
          }
          const rawFlags = bytes[1] ?? 0;
          if ((rawFlags & 0xf0) !== 0) {
            throw new RangeError(
              `Non-zero reserved bits in rewindVote flags: ${rawFlags}`,
            );
          }
          const pause = decodePauseFlagCode(rawFlags & 0x03, 'rewindVote');
          const reason = decodeRewindReasonCode((rawFlags >>> 2) & 0x03, 'rewindVote');
          const branchId = view.getUint32(2, true);
          const targetTick = view.getUint32(6, true);
          return {
            kind: 'core',
            frame: {
              type: 'rewindVote',
              branchId,
              targetTick,
              ...(pause !== undefined ? { pause } : {}),
              ...(reason !== undefined ? { reason } : {}),
            },
          };
        }
        case WS_C2S_REWIND_CANCEL: {
          if (bytes.byteLength !== 5) {
            throw new RangeError(
              `Invalid rewindCancel frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'rewindCancel',
              branchId: view.getUint32(1, true),
            },
          };
        }
        case WS_C2S_DISMISS_SAFE_SPOT: {
          if (bytes.byteLength !== 9) {
            throw new RangeError(
              `Invalid dismissSafeSpot frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'dismissSafeSpot',
              branchId: view.getUint32(1, true),
              safeSpotId: view.getUint32(5, true),
            },
          };
        }
        case WS_C2S_LOBBY_READY: {
          if (bytes.byteLength !== 6) {
            throw new RangeError(`Invalid lobbyReady frame length: ${bytes.byteLength}`);
          }
          const rawFlag = bytes[1] ?? 0;
          if (rawFlag !== 0 && rawFlag !== 1) {
            throw new RangeError(`Invalid lobbyReady flag: ${rawFlag}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'lobbyReady',
              branchId: view.getUint32(2, true),
              ready: rawFlag === 1,
            },
          };
        }
        case WS_C2S_LOBBY_CONFIG: {
          if (bytes.byteLength < 11) {
            throw new RangeError(
              `Truncated lobbyConfig frame header (${bytes.byteLength} B)`,
            );
          }
          const configByteLen = view.getUint16(9, true);
          if (
            configByteLen === 0 ||
            configByteLen > MAX_CONFIG_WIRE_BYTES ||
            bytes.byteLength !== 11 + configByteLen
          ) {
            throw new RangeError(
              `Invalid lobbyConfig frame length: ${bytes.byteLength} (configByteLength=${configByteLen})`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'lobbyConfig',
              branchId: view.getUint32(1, true),
              seed: view.getUint32(5, true),
              config: deps.decodeConfig(bytes.subarray(11, 11 + configByteLen)),
            },
          };
        }
        case WS_C2S_LOBBY_START: {
          if (bytes.byteLength !== 5) {
            throw new RangeError(`Invalid lobbyStart frame length: ${bytes.byteLength}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'lobbyStart',
              branchId: view.getUint32(1, true),
            },
          };
        }
        case WS_C2S_RETURN_TO_LOBBY: {
          if (bytes.byteLength !== 5) {
            throw new RangeError(
              `Invalid returnToLobby frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'returnToLobby',
              branchId: view.getUint32(1, true),
            },
          };
        }
        case WS_C2S_CLOCK_PING: {
          if (bytes.byteLength !== 13) {
            throw new RangeError(
              `Invalid clockPing frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'clockPing',
              branchId: view.getUint32(1, true),
              seq: view.getUint32(5, true),
              clientSendMs: view.getUint32(9, true),
            },
          };
        }
        case WS_C2S_RTC_SIGNAL: {
          if (bytes.byteLength < 10) {
            throw new RangeError(
              `Truncated rtcSignal frame header (${bytes.byteLength} B)`,
            );
          }
          const toSlot = bytes[1] ?? 0;
          assertByteRange(toSlot, 1, deps.maxPlayers, 'rtcSignal.toSlot');
          const signalKind = decodeRtcSignalKindCode(bytes[2] ?? 0);
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(`Non-zero rtcSignal reserved byte: ${reserved}`);
          }
          const payloadByteLen = view.getUint16(8, true);
          if (
            payloadByteLen > MAX_RTC_SIGNAL_BYTES ||
            bytes.byteLength !== 10 + payloadByteLen
          ) {
            throw new RangeError(
              `Invalid rtcSignal frame length: ${bytes.byteLength} (payloadByteLength=${payloadByteLen})`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'rtcSignal',
              branchId: view.getUint32(4, true),
              toSlot,
              signalKind,
              payload: bytes.slice(10, 10 + payloadByteLen),
            },
          };
        }
        default: {
          if (deps.decodeCustomClientFrame !== undefined) {
            const custom = deps.decodeCustomClientFrame(tag, bytes, config);
            if (custom !== null) {
              return { kind: 'custom', opcode: tag, frame: custom };
            }
          }
          throw new RangeError(
            `Unknown client binary frame opcode: 0x${tag.toString(16)}`,
          );
        }
      }
    },

    decodeClientWsFrame(
      bytes: Uint8Array,
      config?: TConfig,
    ): CoreClientWsFrame<TCmd, TMatchStatus, TConfig> | TCustomC2S {
      const tagged = this.decodeClientWsFrameTagged(bytes, config);
      return tagged.frame;
    },

    encodeServerTickFrame(
      branchId: number,
      tick: number,
      commands: readonly TCmd[],
      config?: TConfig,
    ): { readonly frame: Uint8Array; readonly commandsBlob: Uint8Array } {
      const commandsBlob =
        commands.length === 0
          ? new Uint8Array([0])
          : deps.encodeTickCommands(commands, config);
      return {
        frame: encodeServerTickFrameFromBlob(branchId, tick, commandsBlob),
        commandsBlob,
      };
    },

    encodeServerWelcomeFrame(
      welcome: ServerWelcomePayload<TConfig, TMatchStatus>,
    ): Uint8Array {
      assertU32(welcome.seed, 'welcome.seed');
      assertU32(welcome.branchId, 'welcome.branchId');
      assertU32(welcome.currentTick, 'welcome.currentTick');
      assertMatchStatus(welcome.matchStatus);
      const pausedBySlot = welcome.pausedBySlot ?? 0;
      assertByteRange(pausedBySlot, 0, deps.maxPlayers, 'welcome.pausedBySlot');

      const configBytes = deps.encodeConfig(welcome.config);
      if (
        configBytes.byteLength === 0 ||
        configBytes.byteLength > MAX_CONFIG_WIRE_BYTES
      ) {
        throw new RangeError(
          `Invalid welcome configByteLength: ${configBytes.byteLength}`,
        );
      }

      const out = new Uint8Array(23 + configBytes.byteLength);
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
      view.setUint16(21, configBytes.byteLength, true);
      out.set(configBytes, 23);
      return out;
    },

    encodeServerDesyncAlertFrame(
      payload: ServerDesyncAlertPayload<TSlotLabel>,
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
      out[3] = encodeSubsystemSlotCode(payload.subsystem, deps.digestSlotLabels);
      view.setUint32(4, payload.branchId >>> 0, true);
      view.setUint32(8, payload.tick >>> 0, true);
      view.setUint32(12, payload.hashA >>> 0, true);
      view.setUint32(16, payload.hashB >>> 0, true);
      return out;
    },

    encodeServerPendingCommandsFrame(
      payload: ServerPendingCommandsPayload<TCmd>,
      config?: TConfig,
    ): Uint8Array {
      assertU32(payload.branchId, 'pendingCommands.branchId');
      assertU32(payload.tick, 'pendingCommands.tick');
      const targetTick = payload.tick >>> 0;
      const normalized = payload.commands.map((cmd) =>
        cmd.tick === targetTick ? cmd : { ...cmd, tick: targetTick },
      );
      const packetBytes = deps.encodeCommandPacket(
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
    },

    encodeServerRoomResetFrame(
      payload: ServerRoomResetPayload<TConfig>,
    ): Uint8Array {
      assertByteRange(payload.actorSlot, 0, deps.maxPlayers, 'roomReset.actorSlot');
      assertU32(payload.seed, 'roomReset.seed');
      assertU32(payload.branchId, 'roomReset.branchId');
      const configBytes = deps.encodeConfig(payload.config);
      if (
        configBytes.byteLength === 0 ||
        configBytes.byteLength > MAX_CONFIG_WIRE_BYTES
      ) {
        throw new RangeError(
          `Invalid roomReset configByteLength: ${configBytes.byteLength}`,
        );
      }

      const out = new Uint8Array(14 + configBytes.byteLength);
      const view = new DataView(out.buffer);
      out[0] = WS_S2C_ROOM_RESET;
      out[1] = payload.actorSlot & 0xff;
      out[2] = payload.paused ? 1 : 0;
      out[3] = 0;
      view.setUint32(4, payload.seed >>> 0, true);
      view.setUint32(8, payload.branchId >>> 0, true);
      view.setUint16(12, configBytes.byteLength, true);
      out.set(configBytes, 14);
      return out;
    },

    encodeServerLobbyConfigFrame(
      payload: ServerLobbyConfigPayload<TConfig>,
    ): Uint8Array {
      assertByteRange(payload.actorSlot, 0, deps.maxPlayers, 'lobbyConfig.actorSlot');
      assertU32(payload.branchId, 'lobbyConfig.branchId');
      assertU32(payload.seed, 'lobbyConfig.seed');
      const configBytes = deps.encodeConfig(payload.config);
      if (
        configBytes.byteLength === 0 ||
        configBytes.byteLength > MAX_CONFIG_WIRE_BYTES
      ) {
        throw new RangeError(
          `Invalid lobbyConfig configByteLength: ${configBytes.byteLength}`,
        );
      }

      const out = new Uint8Array(14 + configBytes.byteLength);
      const view = new DataView(out.buffer);
      out[0] = WS_S2C_LOBBY_CONFIG;
      out[1] = payload.actorSlot & 0xff;
      out[2] = 0;
      out[3] = 0;
      view.setUint32(4, payload.branchId >>> 0, true);
      view.setUint32(8, payload.seed >>> 0, true);
      view.setUint16(12, configBytes.byteLength, true);
      out.set(configBytes, 14);
      return out;
    },

    decodeServerWsFrameTagged(
      bytes: Uint8Array,
      config?: TConfig,
    ): TaggedServerWsFrame<TConfig, TCmd, TSlotLabel, TMatchStatus, TCustomS2C> {
      if (bytes.byteLength < 1) {
        throw new RangeError('Empty server binary frame');
      }
      const tag = bytes[0] ?? 0;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

      switch (tag) {
        case WS_S2C_TICK: {
          const branchRes = decodeVarintU32(bytes, 1);
          const tickRes = decodeVarintU32(bytes, branchRes.nextOffset);
          const commands = deps.decodeTickCommands(
            bytes.subarray(tickRes.nextOffset),
            tickRes.value,
            config,
          );
          return {
            kind: 'core',
            frame: {
              type: 'tick',
              branchId: branchRes.value,
              tick: tickRes.value,
              commands,
            },
          };
        }
        case WS_S2C_WELCOME: {
          if (bytes.byteLength < 23) {
            throw new RangeError(
              `Truncated welcome frame header (${bytes.byteLength} B)`,
            );
          }
          const configByteLen = view.getUint16(21, true);
          if (
            configByteLen === 0 ||
            configByteLen > MAX_CONFIG_WIRE_BYTES ||
            bytes.byteLength !== 23 + configByteLen
          ) {
            throw new RangeError(
              `Invalid welcome frame length: ${bytes.byteLength} (configByteLength=${configByteLen})`,
            );
          }
          const slot = bytes[1] ?? 0;
          if (slot > deps.maxPlayers) {
            throw new RangeError(`Invalid welcome slot: ${slot}`);
          }
          const role = decodeRoleCode(bytes[2] ?? 0);
          const rawPaused = bytes[3] ?? 0;
          if (rawPaused !== 0 && rawPaused !== 1) {
            throw new RangeError(`Invalid welcome paused flag: ${rawPaused}`);
          }
          const matchStatus = assertMatchStatus(bytes[4] ?? 0);
          const pausedBySlot = bytes[7] ?? 0;
          if (pausedBySlot > deps.maxPlayers) {
            throw new RangeError(`Invalid welcome pausedBySlot: ${pausedBySlot}`);
          }
          const reserved = bytes[8] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(`Non-zero welcome reserved byte: ${reserved}`);
          }
          const decodedConfig = deps.decodeConfig(
            bytes.subarray(23, 23 + configByteLen),
          );
          return {
            kind: 'core',
            frame: {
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
            },
          };
        }
        case WS_S2C_PAUSE_STATE: {
          if (bytes.byteLength !== 12) {
            throw new RangeError(
              `Invalid pauseState frame length: ${bytes.byteLength}`,
            );
          }
          const rawPaused = bytes[1] ?? 0;
          if (rawPaused !== 0 && rawPaused !== 1) {
            throw new RangeError(`Invalid pauseState paused flag: ${rawPaused}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'pauseState',
              paused: rawPaused === 1,
              matchStatus: assertMatchStatus(bytes[2] ?? 0),
              actorSlot: bytes[3] ?? 0,
              branchId: view.getUint32(4, true),
              currentTick: view.getUint32(8, true),
            },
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
          const reason = decodeRewindReasonCode(
            (rawFlags >>> 2) & 0x03,
            'rewindProposal',
          );
          const cancelled = (rawFlags & REWIND_PROPOSAL_FLAG_CANCELLED) !== 0;
          const declinedMask = hasDeclined ? (bytes[13] ?? 0) : 0;
          return {
            kind: 'core',
            frame: {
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
            },
          };
        }
        case WS_S2C_REMOTE_BRANCH: {
          if (bytes.byteLength !== 12) {
            throw new RangeError(
              `Invalid remoteBranch frame length: ${bytes.byteLength}`,
            );
          }
          const rawPaused = bytes[1] ?? 0;
          if (rawPaused !== 0 && rawPaused !== 1) {
            throw new RangeError(`Invalid remoteBranch paused flag: ${rawPaused}`);
          }
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(`Non-zero remoteBranch reserved byte: ${reserved}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'remoteBranch',
              paused: rawPaused === 1,
              actorSlot: bytes[2] ?? 0,
              branchId: view.getUint32(4, true),
              targetTick: view.getUint32(8, true),
            },
          };
        }
        case WS_S2C_PEER_ROSTER: {
          if (bytes.byteLength !== 12) {
            throw new RangeError(
              `Invalid peerRoster frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'peerRoster',
              connectedMask: bytes[1] ?? 0,
              uploaderSlot: bytes[2] ?? 0,
              playerCount: bytes[3] ?? 0,
              branchId: view.getUint32(4, true),
              currentTick: view.getUint32(8, true),
            },
          };
        }
        case WS_S2C_SAFE_SPOT: {
          if (bytes.byteLength !== 16) {
            throw new RangeError(`Invalid safeSpot frame length: ${bytes.byteLength}`);
          }
          if ((bytes[2] ?? 0) !== 0 || (bytes[3] ?? 0) !== 0) {
            throw new RangeError('Non-zero safeSpot reserved bytes');
          }
          return {
            kind: 'core',
            frame: {
              type: 'safeSpot',
              disconnectedSlot: bytes[1] ?? 0,
              safeSpotId: view.getUint32(4, true),
              branchId: view.getUint32(8, true),
              tick: view.getUint32(12, true),
            },
          };
        }
        case WS_S2C_DESYNC_ALERT: {
          if (bytes.byteLength !== 20) {
            throw new RangeError(
              `Invalid desyncAlert frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'desyncAlert',
              slotA: bytes[1] ?? 0,
              slotB: bytes[2] ?? 0,
              subsystem: decodeSubsystemSlotCode(bytes[3] ?? 0, deps.digestSlotLabels),
              branchId: view.getUint32(4, true),
              tick: view.getUint32(8, true),
              hashA: view.getUint32(12, true),
              hashB: view.getUint32(16, true),
            },
          };
        }
        case WS_S2C_ERROR: {
          if (
            bytes.byteLength < 2 ||
            bytes.byteLength > 2 + NET_TUNING.maxErrorMessageBytes
          ) {
            throw new RangeError(`Invalid error frame length: ${bytes.byteLength}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'error',
              errorCode: bytes[1] ?? 0,
              message: UTF8_DECODER.decode(bytes.subarray(2)),
            },
          };
        }
        case WS_S2C_HASH_CHECK: {
          if (bytes.byteLength !== 9) {
            throw new RangeError(`Invalid hashCheck frame length: ${bytes.byteLength}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'hashCheck',
              branchId: view.getUint32(1, true),
              tick: view.getUint32(5, true),
            },
          };
        }
        case WS_S2C_PLAYER_DIRECTORY: {
          if (bytes.byteLength < 8) {
            throw new RangeError(
              `Invalid playerDirectory frame length: ${bytes.byteLength}`,
            );
          }
          const playerCount = bytes[1] ?? 0;
          assertByteRange(
            playerCount,
            1,
            deps.maxPlayers,
            'playerDirectory.playerCount',
          );
          const spectatorCount = bytes[2] ?? 0;
          const entryCount = bytes[3] ?? 0;
          const branchId = view.getUint32(4, true);
          const { players, nextOffset } = readPlayerDirectoryRecords(
            bytes,
            8,
            entryCount,
            deps.maxPlayers,
          );
          if (nextOffset !== bytes.byteLength) {
            throw new RangeError(
              `playerDirectory frame has ${bytes.byteLength - nextOffset} trailing byte(s)`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'playerDirectory',
              branchId,
              playerCount,
              spectatorCount,
              players,
            },
          };
        }
        case WS_S2C_PENDING_COMMANDS: {
          if (bytes.byteLength > NET_TUNING.maxCommandPacketBytes) {
            throw new RangeError(
              `Server pendingCommands frame (${bytes.byteLength} B) exceeds maxCommandPacketBytes`,
            );
          }
          const packet = deps.decodeCommandPacket(bytes.subarray(1), config);
          return {
            kind: 'core',
            frame: {
              type: 'pendingCommands',
              branchId: packet.branchId,
              tick: packet.tick,
              commands: packet.commands,
            },
          };
        }
        case WS_S2C_SAFE_SPOT_DISMISSED: {
          if (bytes.byteLength !== 9) {
            throw new RangeError(
              `Invalid safeSpotDismissed frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'safeSpotDismissed',
              branchId: view.getUint32(1, true),
              safeSpotId: view.getUint32(5, true),
            },
          };
        }
        case WS_S2C_ROOM_RESET: {
          if (bytes.byteLength < 14) {
            throw new RangeError(
              `Truncated roomReset frame header (${bytes.byteLength} B)`,
            );
          }
          const configByteLen = view.getUint16(12, true);
          if (
            configByteLen === 0 ||
            configByteLen > MAX_CONFIG_WIRE_BYTES ||
            bytes.byteLength !== 14 + configByteLen
          ) {
            throw new RangeError(
              `Invalid roomReset frame length: ${bytes.byteLength} (configByteLength=${configByteLen})`,
            );
          }
          const actorSlot = bytes[1] ?? 0;
          assertByteRange(actorSlot, 0, deps.maxPlayers, 'roomReset.actorSlot');
          const rawPaused = bytes[2] ?? 0;
          if (rawPaused !== 0 && rawPaused !== 1) {
            throw new RangeError(`Invalid roomReset paused flag: ${rawPaused}`);
          }
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(`Non-zero roomReset reserved byte: ${reserved}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'roomReset',
              actorSlot,
              paused: rawPaused === 1,
              seed: view.getUint32(4, true),
              branchId: view.getUint32(8, true),
              config: deps.decodeConfig(bytes.subarray(14, 14 + configByteLen)),
            },
          };
        }
        case WS_S2C_LOBBY_STATE: {
          if (bytes.byteLength !== 12) {
            throw new RangeError(`Invalid lobbyState frame length: ${bytes.byteLength}`);
          }
          const rawFlags = bytes[1] ?? 0;
          if ((rawFlags & 0xfe) !== 0) {
            throw new RangeError(
              `Non-zero reserved bits in lobbyState flags: ${rawFlags}`,
            );
          }
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(`Non-zero lobbyState reserved byte: ${reserved}`);
          }
          return {
            kind: 'core',
            frame: {
              type: 'lobbyState',
              inLobby: (rawFlags & 0x01) !== 0,
              readyMask: bytes[2] ?? 0,
              branchId: view.getUint32(4, true),
              countdownMs: view.getUint32(8, true),
            },
          };
        }
        case WS_S2C_LOBBY_CONFIG: {
          if (bytes.byteLength < 14) {
            throw new RangeError(
              `Truncated lobbyConfig frame header (${bytes.byteLength} B)`,
            );
          }
          const configByteLen = view.getUint16(12, true);
          if (
            configByteLen === 0 ||
            configByteLen > MAX_CONFIG_WIRE_BYTES ||
            bytes.byteLength !== 14 + configByteLen
          ) {
            throw new RangeError(
              `Invalid lobbyConfig frame length: ${bytes.byteLength} (configByteLength=${configByteLen})`,
            );
          }
          const actorSlot = bytes[1] ?? 0;
          assertByteRange(actorSlot, 0, deps.maxPlayers, 'lobbyConfig.actorSlot');
          if ((bytes[2] ?? 0) !== 0 || (bytes[3] ?? 0) !== 0) {
            throw new RangeError('Non-zero lobbyConfig reserved bytes');
          }
          return {
            kind: 'core',
            frame: {
              type: 'lobbyConfig',
              actorSlot,
              branchId: view.getUint32(4, true),
              seed: view.getUint32(8, true),
              config: deps.decodeConfig(bytes.subarray(14, 14 + configByteLen)),
            },
          };
        }
        case WS_S2C_CLOCK_PONG: {
          if (bytes.byteLength !== 17) {
            throw new RangeError(
              `Invalid clockPong frame length: ${bytes.byteLength}`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'clockPong',
              branchId: view.getUint32(1, true),
              seq: view.getUint32(5, true),
              clientSendMs: view.getUint32(9, true),
              serverTick: view.getUint32(13, true),
            },
          };
        }
        case WS_S2C_RTC_SIGNAL: {
          if (bytes.byteLength < 10) {
            throw new RangeError(
              `Truncated rtcSignal frame header (${bytes.byteLength} B)`,
            );
          }
          const fromSlot = bytes[1] ?? 0;
          assertByteRange(fromSlot, 1, deps.maxPlayers, 'rtcSignal.fromSlot');
          const signalKind = decodeRtcSignalKindCode(bytes[2] ?? 0);
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(`Non-zero rtcSignal reserved byte: ${reserved}`);
          }
          const payloadByteLen = view.getUint16(8, true);
          if (
            payloadByteLen > MAX_RTC_SIGNAL_BYTES ||
            bytes.byteLength !== 10 + payloadByteLen
          ) {
            throw new RangeError(
              `Invalid rtcSignal frame length: ${bytes.byteLength} (payloadByteLength=${payloadByteLen})`,
            );
          }
          return {
            kind: 'core',
            frame: {
              type: 'rtcSignal',
              branchId: view.getUint32(4, true),
              fromSlot,
              signalKind,
              payload: bytes.slice(10, 10 + payloadByteLen),
            },
          };
        }
        default: {
          if (deps.decodeCustomServerFrame !== undefined) {
            const custom = deps.decodeCustomServerFrame(tag, bytes, config);
            if (custom !== null) {
              return { kind: 'custom', opcode: tag, frame: custom };
            }
          }
          throw new RangeError(
            `Unknown server binary frame opcode: 0x${tag.toString(16)}`,
          );
        }
      }
    },

    decodeServerWsFrame(
      bytes: Uint8Array,
      config?: TConfig,
    ): CoreServerWsFrame<TConfig, TCmd, TSlotLabel, TMatchStatus> | TCustomS2C {
      const tagged = this.decodeServerWsFrameTagged(bytes, config);
      return tagged.frame;
    },
  };
}
