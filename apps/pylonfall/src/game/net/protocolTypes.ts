import {
  CLOSE_REASON_SUPERSEDED,
  HEX_TOKEN_RE,
  MAX_DISPLAY_NAME_BYTES,
  MAX_DISPLAY_NAME_LEN,
  MAX_ROOM_ID_LEN,
  NET_TUNING,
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
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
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
  WS_S2C_SAFE_SPOT,
  WS_S2C_SAFE_SPOT_DISMISSED,
  WS_S2C_TICK,
  WS_S2C_WELCOME,
  WS_TOKEN_PROTOCOL_PREFIX,
  buildClientWsProtocols as buildEngineClientWsProtocols,
  bytesToHex,
  coerceBinaryPayload,
  countMaskBits,
  decodeRewindReasonCode,
  encodeRewindReasonCode,
  extractWsSessionToken,
  findFirstDivergingSlot,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  getDigestHashForSlotLabel,
  hasSlotInMask,
  hexToBytes,
  isPlainRecord,
  isValidRoomId,
  parseDisconnectSafeSpotSlot,
  sanitizeDisplayName,
  toUint8Array,
} from '@terribleturtles/ironstep/protocol';
import type {
  BaseJoinRoomRequest,
  CatchupTickEntry as EngineCatchupTickEntry,
  ClientHeartbeatPayload as EngineClientHeartbeatPayload,
  ClientLobbyConfigPayload as EngineClientLobbyConfigPayload,
  ClientSnapshotUploadPayload,
  CoreClientWsFrame,
  CoreServerWsFrame,
  DigestSubsystemName,
  JoinRoomResponse as EngineJoinRoomResponse,
  RewindProposalReason,
  RoomBugBundle as EngineRoomBugBundle,
  RoomCatchupBundle as EngineRoomCatchupBundle,
  RoomCatchupRewindProposal,
  RoomDesyncRecord as EngineRoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
  ServerDesyncAlertPayload as EngineServerDesyncAlertPayload,
  ServerLobbyConfigPayload as EngineServerLobbyConfigPayload,
  ServerLobbyStatePayload,
  ServerPauseStatePayload as EngineServerPauseStatePayload,
  ServerPeerRosterPayload,
  ServerPendingCommandsPayload as EngineServerPendingCommandsPayload,
  ServerPlayerDirectoryPayload,
  ServerRemoteBranchPayload,
  ServerRewindProposalPayload,
  ServerRoomResetPayload as EngineServerRoomResetPayload,
  ServerSafeSpotDismissedPayload,
  ServerSafeSpotPayload,
  ServerWelcomePayload as EngineServerWelcomePayload,
} from '@terribleturtles/ironstep/protocol';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SWARM_DIGEST_SLOT_LABELS,
} from '../sim/config.ts';
import type { MatchStatus, SwarmCommand, SwarmSimConfig } from '../sim/config.ts';

export {
  CLOSE_REASON_SUPERSEDED,
  HEX_TOKEN_RE,
  MAX_DISPLAY_NAME_BYTES,
  MAX_DISPLAY_NAME_LEN,
  MAX_ROOM_ID_LEN,
  NET_TUNING,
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
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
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
  WS_S2C_SAFE_SPOT,
  WS_S2C_SAFE_SPOT_DISMISSED,
  WS_S2C_TICK,
  WS_S2C_WELCOME,
  WS_TOKEN_PROTOCOL_PREFIX,
  bytesToHex,
  coerceBinaryPayload,
  countMaskBits,
  decodeRewindReasonCode,
  encodeRewindReasonCode,
  extractWsSessionToken,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  hasSlotInMask,
  hexToBytes,
  isPlainRecord,
  isValidRoomId,
  parseDisconnectSafeSpotSlot,
  sanitizeDisplayName,
  toUint8Array,
};

export type {
  ClientSnapshotUploadPayload,
  RewindProposalReason,
  RoomCatchupRewindProposal,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
  ServerLobbyStatePayload,
  ServerPeerRosterPayload,
  ServerPlayerDirectoryPayload,
  ServerRemoteBranchPayload,
  ServerRewindProposalPayload,
  ServerSafeSpotDismissedPayload,
  ServerSafeSpotPayload,
};

/** Binary catch-up bundle magic "PFCB" (Pylon Fall Catch-up Bundle) in little-endian u32. */
export const CATCHUP_BUNDLE_MAGIC = 0x42434650 as const;

export const WS_KEEPALIVE_PING = 'pf:ping' as const;
export const WS_KEEPALIVE_PONG = 'pf:pong' as const;
export const WS_SUBPROTOCOL_V1 = 'pylonfall.v1' as const;

// --- Pylon Fall Custom Extension Opcodes ---
export const WS_C2S_CONTINUE_SANDBOX = 0x06 as const;
export const WS_C2S_HOST_RESET = 0x09 as const;
export const WS_C2S_CURSOR = 0x0a as const;
export const WS_S2C_PEER_CURSOR = 0x1d as const;

export type PeerCursorTool = 'inspect' | 'place' | 'remove';

export type SwarmDigestSlotLabel = (typeof SWARM_DIGEST_SLOT_LABELS)[number];
export type DesyncSubsystemName = DigestSubsystemName<SwarmDigestSlotLabel>;

export type ClientHeartbeatPayload = EngineClientHeartbeatPayload<MatchStatus>;
export type ClientLobbyConfigPayload =
  EngineClientLobbyConfigPayload<SwarmSimConfig>;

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

export type PylonCustomClientWsFrame =
  | {
      readonly type: 'continueSandbox';
      readonly branchId: number;
    }
  | ({
      readonly type: 'hostReset';
    } & ClientHostResetPayload)
  | ({
      readonly type: 'cursor';
    } & ClientCursorPayload);

export type ClientWsFrame =
  | CoreClientWsFrame<SwarmCommand, MatchStatus, SwarmSimConfig>
  | PylonCustomClientWsFrame;

export type ServerWelcomePayload = EngineServerWelcomePayload<
  SwarmSimConfig,
  MatchStatus
>;
export type ServerPauseStatePayload = EngineServerPauseStatePayload<MatchStatus>;
export type ServerDesyncAlertPayload =
  EngineServerDesyncAlertPayload<SwarmDigestSlotLabel>;
export type ServerPendingCommandsPayload =
  EngineServerPendingCommandsPayload<SwarmCommand>;
export type ServerRoomResetPayload = EngineServerRoomResetPayload<SwarmSimConfig>;
export type ServerLobbyConfigPayload =
  EngineServerLobbyConfigPayload<SwarmSimConfig>;

export interface ServerPeerCursorPayload {
  readonly slot: number;
  readonly tool: PeerCursorTool;
  readonly buildingId: number;
  readonly tileX: number;
  readonly tileY: number;
}

export type PylonCustomServerWsFrame = {
  readonly type: 'peerCursor';
} & ServerPeerCursorPayload;

export type ServerWsFrame =
  | CoreServerWsFrame<
      SwarmSimConfig,
      SwarmCommand,
      SwarmDigestSlotLabel,
      MatchStatus
    >
  | PylonCustomServerWsFrame;

export type RoomCatchupBundle = EngineRoomCatchupBundle<
  SwarmSimConfig,
  SwarmCommand,
  MatchStatus
>;
export type CatchupTickEntry = EngineCatchupTickEntry<SwarmCommand>;

export interface JoinRoomRequest extends BaseJoinRoomRequest {
  readonly presetId?: number;
  readonly mapLayoutId?: number;
  readonly allowDebugCommands?: boolean;
}

export type JoinRoomResponse = EngineJoinRoomResponse<MatchStatus>;
export type RoomDesyncRecord = EngineRoomDesyncRecord<SwarmDigestSlotLabel>;
export type RoomBugBundle = EngineRoomBugBundle<SwarmDigestSlotLabel>;

export function isValidSwarmMatchStatus(raw: number): raw is MatchStatus {
  return (
    raw === MATCH_STATUS_ACTIVE ||
    raw === MATCH_STATUS_VICTORY ||
    raw === MATCH_STATUS_DEFEAT
  );
}

export function buildClientWsProtocols(sessionToken: string): string[] {
  return buildEngineClientWsProtocols(sessionToken, WS_SUBPROTOCOL_V1);
}

export function getDigestHashForSubsystem(
  digest: StateDigest,
  subsystem: DesyncSubsystemName,
): number {
  return getDigestHashForSlotLabel(digest, subsystem, SWARM_DIGEST_SLOT_LABELS);
}

export function findFirstDivergingSubsystem(
  a: StateDigest,
  b: StateDigest,
): {
  readonly name: DesyncSubsystemName;
  readonly code: number;
  readonly hashA: number;
  readonly hashB: number;
} | null {
  return findFirstDivergingSlot(a, b, SWARM_DIGEST_SLOT_LABELS);
}
