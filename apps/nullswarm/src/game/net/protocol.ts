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
  coerceBinaryPayload,
  createLockstepProtocolCodec,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientReturnToLobbyFrame,
  encodeServerLobbyStateFrame,
  isPlainRecord,
  isValidRoomId,
  parseBaseJoinRoomRequest,
  toUint8Array,
} from '@terribleturtles/ironstep/protocol';
import type {
  BaseJoinRoomRequest,
  CatchupTickEntry,
  ClientLobbyConfigPayload,
  JoinRoomResponse as EngineJoinRoomResponse,
  LockstepProtocolCodec,
  RewindProposalReason,
  RoomBugBundle as EngineRoomBugBundle,
  RoomCatchupBundle as EngineRoomCatchupBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  ServerLobbyConfigPayload,
  ServerLobbyStatePayload,
} from '@terribleturtles/ironstep/protocol';
import {
  decodeCommandPacket,
  decodeTickCommands,
  encodeCommandPacket,
  encodeTickCommands,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from '../sim/codec.ts';
import {
  MAX_PLAYER_COUNT,
  NULLSWARM_DIGEST_SLOT_LABELS,
  isValidMatchStatus,
  isValidStageLayout,
} from '../sim/config.ts';
import type {
  MatchStatus,
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmDigestSlotLabel,
  StageLayoutId,
} from '../sim/config.ts';

export const WS_SUBPROTOCOL_V1 = 'nullswarm.v1' as const;
export const WS_KEEPALIVE_PING = 'NS_PING' as const;
export const WS_KEEPALIVE_PONG = 'NS_PONG' as const;
/** Catch-up bundle magic "NSCB" (Null Swarm Catchup Bundle) in little-endian u32. */
export const CATCHUP_BUNDLE_MAGIC = 0x4243534e as const;

export interface JoinRoomRequest extends BaseJoinRoomRequest {
  readonly stageLayout?: StageLayoutId;
}
export type JoinRoomResponse = EngineJoinRoomResponse<MatchStatus>;
export type RoomBugBundle = EngineRoomBugBundle<NullSwarmDigestSlotLabel>;
export type RoomCatchupBundle = EngineRoomCatchupBundle<
  NullSwarmConfig,
  NullSwarmCommand,
  MatchStatus
>;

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
  coerceBinaryPayload,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientReturnToLobbyFrame,
  encodeServerLobbyStateFrame,
  isPlainRecord,
  isValidRoomId,
  toUint8Array,
};
export type {
  CatchupTickEntry,
  ClientLobbyConfigPayload,
  RewindProposalReason,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  ServerLobbyConfigPayload,
  ServerLobbyStatePayload,
};

export const NULLSWARM_PROTOCOL_CODEC: LockstepProtocolCodec<
  NullSwarmConfig,
  NullSwarmCommand,
  NullSwarmDigestSlotLabel,
  MatchStatus
> = createLockstepProtocolCodec<
  NullSwarmConfig,
  NullSwarmCommand,
  NullSwarmDigestSlotLabel,
  MatchStatus
>({
  maxPlayers: MAX_PLAYER_COUNT,
  wsSubprotocol: WS_SUBPROTOCOL_V1,
  keepalivePing: WS_KEEPALIVE_PING,
  keepalivePong: WS_KEEPALIVE_PONG,
  catchupMagic: CATCHUP_BUNDLE_MAGIC,
  digestSlotLabels: NULLSWARM_DIGEST_SLOT_LABELS,
  isValidMatchStatus,
  encodeConfig: writeNullSwarmConfigLE,
  decodeConfig: readNullSwarmConfigLE,
  encodeCommandPacket,
  decodeCommandPacket,
  encodeTickCommands,
  decodeTickCommands,
});

export function parseJoinRoomRequest(rawBody: unknown): JoinRoomRequest {
  const base = parseBaseJoinRoomRequest(rawBody);
  if (
    base.playerCount !== undefined &&
    (base.playerCount < 1 || base.playerCount > MAX_PLAYER_COUNT)
  ) {
    throw new RangeError(
      `Invalid playerCount: ${base.playerCount} (expected 1..${MAX_PLAYER_COUNT})`,
    );
  }
  if (
    isPlainRecord(rawBody) &&
    'stageLayout' in rawBody &&
    rawBody['stageLayout'] !== undefined
  ) {
    const rawStage = rawBody['stageLayout'];
    if (
      typeof rawStage !== 'number' ||
      !Number.isInteger(rawStage) ||
      !isValidStageLayout(rawStage)
    ) {
      throw new RangeError(
        `Invalid stageLayout: ${String(rawStage)} (expected 0..3)`,
      );
    }
    return {
      ...base,
      stageLayout: rawStage,
    };
  }
  return base;
}

export function parseJoinRoomResponse(raw: unknown): JoinRoomResponse {
  return NULLSWARM_PROTOCOL_CODEC.parseJoinRoomResponse(raw);
}
