import type { CommandPacket } from '../sim/replayCodec.ts';
import type { BaseSimCommand, StateDigest } from '../sim/types.ts';
import {
  CATCHUP_BUNDLE_VERSION,
  LOCKSTEP_CATCHUP_MAGIC,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
  createCatchupBundleCodecs,
} from './catchupBundle.ts';
import {
  parseBaseJoinRoomRequest,
  parseJoinRoomResponse,
  parseRoomBugBundle,
} from './httpJson.ts';
import {
  DEFAULT_RTC_REDUNDANCY_K,
  MAX_RTC_CUSTOM_PAYLOAD_BYTES,
  MAX_RTC_DATACHANNEL_BYTES,
  MAX_RTC_REDUNDANCY_K,
  MIN_RTC_REDUNDANCY_K,
  RTC_P2P_CUSTOM,
  RTC_P2P_INPUT_BUNDLE,
  RTC_P2P_PING,
  RTC_P2P_PONG,
  RTC_P2P_TICK_BUNDLE,
  RtcSlidingTickWindow,
  createRtcFrameCodecs,
  encodeRtcCustomFrame,
  encodeRtcPingFrame,
  encodeRtcPongFrame,
  validateRtcRedundancyK,
} from './rtcFrames.ts';
import type {
  RtcCustomPayload,
  RtcFrameCodecs,
  RtcFramesCodecDeps,
  RtcInputBundleEntry,
  RtcInputBundlePayload,
  RtcPeerFrame,
  RtcPingPayload,
  RtcPongPayload,
  RtcSlidingTickEntry,
  RtcTickBundleEncodeEntry,
  RtcTickBundleEncodePayload,
  RtcTickBundleEntry,
  RtcTickBundlePayload,
} from './rtcFrames.ts';
import {
  SNAPSHOT_SHA256_BYTES,
  sha256Bytes,
} from './sha256.ts';
import {
  CLOSE_REASON_SUPERSEDED,
  DEFAULT_DIGEST_SLOT_LABELS,
  DEFAULT_WS_KEEPALIVE_PING,
  DEFAULT_WS_KEEPALIVE_PONG,
  DEFAULT_WS_SUBPROTOCOL,
  HEX_TOKEN_RE,
  LOCKSTEP_MATCH_ACTIVE,
  MAX_CONFIG_WIRE_BYTES,
  MAX_DISPLAY_NAME_BYTES,
  MAX_DISPLAY_NAME_LEN,
  MAX_ROOM_ID_LEN,
  MAX_RTC_SIGNAL_BYTES,
  MAX_SUPPORTED_PLAYERS,
  NET_TUNING,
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
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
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
  WS_TOKEN_PROTOCOL_PREFIX,
  buildClientWsProtocols,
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
  isU8MatchStatus,
  isValidRoomId,
  parseDisconnectSafeSpotSlot,
  resolveLockstepTickIntervals,
  sanitizeDisplayName,
  toUint8Array,
} from './types.ts';
import type {
  BaseJoinRoomRequest,
  CatchupTickEntry,
  ClientClockPingPayload,
  ClientHeartbeatPayload,
  ClientLobbyConfigPayload,
  ClientRtcSignalPayload,
  ClientSnapshotUploadPayload,
  CoreClientWsFrame,
  CoreServerWsFrame,
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  DigestSubsystemName,
  JoinRoomResponse,
  LockstepTickIntervals,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomCatchupRewindProposal,
  RoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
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
import {
  createWsFrameCodecs,
  encodeClientClockPingFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
  encodeClientReturnToLobbyFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientRtcSignalFrame,
  encodeClientSnapshotUploadFrame,
  encodeServerClockPongFrame,
  encodeServerErrorFrame,
  encodeServerHashCheckFrame,
  encodeServerLobbyStateFrame,
  encodeServerPauseStateFrame,
  encodeServerPeerRosterFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRtcSignalFrame,
  encodeServerSafeSpotDismissedFrame,
  encodeServerSafeSpotFrame,
} from './wsFrames.ts';

export {
  CATCHUP_BUNDLE_VERSION,
  CLOSE_REASON_SUPERSEDED,
  DEFAULT_DIGEST_SLOT_LABELS,
  DEFAULT_RTC_REDUNDANCY_K,
  DEFAULT_WS_KEEPALIVE_PING,
  DEFAULT_WS_KEEPALIVE_PONG,
  DEFAULT_WS_SUBPROTOCOL,
  HEX_TOKEN_RE,
  LOCKSTEP_CATCHUP_MAGIC,
  LOCKSTEP_MATCH_ACTIVE,
  MAX_CONFIG_WIRE_BYTES,
  MAX_DISPLAY_NAME_BYTES,
  MAX_DISPLAY_NAME_LEN,
  MAX_ROOM_ID_LEN,
  MAX_RTC_CUSTOM_PAYLOAD_BYTES,
  MAX_RTC_DATACHANNEL_BYTES,
  MAX_RTC_REDUNDANCY_K,
  MAX_RTC_SIGNAL_BYTES,
  MAX_SUPPORTED_PLAYERS,
  MIN_RTC_REDUNDANCY_K,
  NET_TUNING,
  RTC_P2P_CUSTOM,
  RTC_P2P_INPUT_BUNDLE,
  RTC_P2P_PING,
  RTC_P2P_PONG,
  RTC_P2P_TICK_BUNDLE,
  RtcSlidingTickWindow,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
  SNAPSHOT_SHA256_BYTES,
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
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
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
  WS_TOKEN_PROTOCOL_PREFIX,
  buildClientWsProtocols,
  bytesToHex,
  coerceBinaryPayload,
  countMaskBits,
  createRtcFrameCodecs,
  decodeRewindReasonCode,
  encodeClientClockPingFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
  encodeClientReturnToLobbyFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientRtcSignalFrame,
  encodeClientSnapshotUploadFrame,
  encodeRewindReasonCode,
  encodeRtcCustomFrame,
  encodeRtcPingFrame,
  encodeRtcPongFrame,
  encodeServerClockPongFrame,
  encodeServerErrorFrame,
  encodeServerHashCheckFrame,
  encodeServerLobbyStateFrame,
  encodeServerPauseStateFrame,
  encodeServerPeerRosterFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRtcSignalFrame,
  encodeServerSafeSpotDismissedFrame,
  encodeServerSafeSpotFrame,
  extractWsSessionToken,
  findFirstDivergingSlot,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  getDigestHashForSlotLabel,
  hasSlotInMask,
  hexToBytes,
  isPlainRecord,
  isU8MatchStatus,
  isValidRoomId,
  parseBaseJoinRoomRequest,
  parseDisconnectSafeSpotSlot,
  parseJoinRoomResponse,
  parseRoomBugBundle,
  resolveLockstepTickIntervals,
  sanitizeDisplayName,
  sha256Bytes,
  toUint8Array,
  validateRtcRedundancyK,
};

export type {
  BaseJoinRoomRequest,
  CatchupTickEntry,
  ClientClockPingPayload,
  ClientHeartbeatPayload,
  ClientLobbyConfigPayload,
  ClientRtcSignalPayload,
  ClientSnapshotUploadPayload,
  CoreClientWsFrame,
  CoreServerWsFrame,
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  DigestSubsystemName,
  JoinRoomResponse,
  LockstepTickIntervals,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomCatchupRewindProposal,
  RoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
  RtcCustomPayload,
  RtcFrameCodecs,
  RtcFramesCodecDeps,
  RtcInputBundleEntry,
  RtcInputBundlePayload,
  RtcPeerFrame,
  RtcPingPayload,
  RtcPongPayload,
  RtcSignalKind,
  RtcSlidingTickEntry,
  RtcTickBundleEncodeEntry,
  RtcTickBundleEncodePayload,
  RtcTickBundleEntry,
  RtcTickBundlePayload,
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
};

export interface LockstepProtocolCodecSpec<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TCustomS2C = never,
> {
  readonly maxPlayers?: number;
  readonly wsSubprotocol?: string;
  readonly keepalivePing?: string;
  readonly keepalivePong?: string;
  readonly catchupMagic?: number;
  readonly digestSlotLabels?: DigestSlotLabelsTuple<TSlotLabel>;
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

export interface LockstepProtocolCodec<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TCustomS2C = never,
> {
  readonly maxPlayers: number;
  readonly wsSubprotocol: string;
  readonly keepalivePing: string;
  readonly keepalivePong: string;
  readonly catchupMagic: number;
  readonly digestSlotLabels: DigestSlotLabelsTuple<TSlotLabel>;
  isValidMatchStatus(raw: number): raw is TMatchStatus;
  encodeConfig(config: TConfig): Uint8Array;
  decodeConfig(bytes: Uint8Array): TConfig;
  encodeTickCommands(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeTickCommands(bytes: Uint8Array, tick: number, config?: TConfig): TCmd[];
  buildClientWsProtocols(sessionToken: string): string[];
  encodeClientCommandsFrame(packet: CommandPacket<TCmd>, config?: TConfig): Uint8Array;
  encodeClientHeartbeatFrame(hb: ClientHeartbeatPayload<TMatchStatus>): Uint8Array;
  encodeClientSnapshotUploadFrame(upload: ClientSnapshotUploadPayload): Uint8Array;
  encodeClientPauseFrame(branchId: number, paused: boolean): Uint8Array;
  encodeClientRewindVoteFrame(
    branchId: number,
    targetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): Uint8Array;
  encodeClientRewindCancelFrame(branchId: number): Uint8Array;
  encodeClientDismissSafeSpotFrame(branchId: number, safeSpotId: number): Uint8Array;
  encodeClientLobbyReadyFrame(branchId: number, ready: boolean): Uint8Array;
  encodeClientLobbyConfigFrame(payload: ClientLobbyConfigPayload<TConfig>): Uint8Array;
  encodeClientLobbyStartFrame(branchId: number): Uint8Array;
  encodeClientReturnToLobbyFrame(branchId: number): Uint8Array;
  encodeClientClockPingFrame(payload: ClientClockPingPayload): Uint8Array;
  encodeClientRtcSignalFrame(payload: ClientRtcSignalPayload): Uint8Array;
  decodeClientWsFrameTagged(
    bytes: Uint8Array,
    config?: TConfig,
  ): TaggedClientWsFrame<TCmd, TMatchStatus, TCustomC2S, TConfig>;
  decodeClientWsFrame(
    bytes: Uint8Array,
    config?: TConfig,
  ): CoreClientWsFrame<TCmd, TMatchStatus, TConfig> | TCustomC2S;
  encodeServerTickFrame(
    branchId: number,
    tick: number,
    commands: readonly TCmd[],
    config?: TConfig,
  ): { readonly frame: Uint8Array; readonly commandsBlob: Uint8Array };
  encodeServerWelcomeFrame(
    welcome: ServerWelcomePayload<TConfig, TMatchStatus>,
  ): Uint8Array;
  encodeServerPauseStateFrame(
    payload: ServerPauseStatePayload<TMatchStatus>,
  ): Uint8Array;
  encodeServerRewindProposalFrame(payload: ServerRewindProposalPayload): Uint8Array;
  encodeServerRemoteBranchFrame(payload: ServerRemoteBranchPayload): Uint8Array;
  encodeServerPeerRosterFrame(payload: ServerPeerRosterPayload): Uint8Array;
  encodeServerSafeSpotFrame(payload: ServerSafeSpotPayload): Uint8Array;
  encodeServerDesyncAlertFrame(
    payload: ServerDesyncAlertPayload<TSlotLabel>,
  ): Uint8Array;
  encodeServerErrorFrame(errorCode: number, message: string): Uint8Array;
  encodeServerHashCheckFrame(branchId: number, tick: number): Uint8Array;
  encodeServerPlayerDirectoryFrame(payload: ServerPlayerDirectoryPayload): Uint8Array;
  encodeServerPendingCommandsFrame(
    payload: ServerPendingCommandsPayload<TCmd>,
    config?: TConfig,
  ): Uint8Array;
  encodeServerSafeSpotDismissedFrame(
    payload: ServerSafeSpotDismissedPayload,
  ): Uint8Array;
  encodeServerRoomResetFrame(payload: ServerRoomResetPayload<TConfig>): Uint8Array;
  encodeServerLobbyStateFrame(payload: ServerLobbyStatePayload): Uint8Array;
  encodeServerLobbyConfigFrame(payload: ServerLobbyConfigPayload<TConfig>): Uint8Array;
  encodeServerClockPongFrame(payload: ServerClockPongPayload): Uint8Array;
  encodeServerRtcSignalFrame(payload: ServerRtcSignalPayload): Uint8Array;
  decodeServerWsFrameTagged(
    bytes: Uint8Array,
    config?: TConfig,
  ): TaggedServerWsFrame<TConfig, TCmd, TSlotLabel, TMatchStatus, TCustomS2C>;
  decodeServerWsFrame(
    bytes: Uint8Array,
    config?: TConfig,
  ): CoreServerWsFrame<TConfig, TCmd, TSlotLabel, TMatchStatus> | TCustomS2C;
  encodeRtcInputBundleFrame(
    payload: RtcInputBundlePayload<TCmd>,
    config?: TConfig,
  ): Uint8Array;
  encodeRtcTickBundleFrame(
    payload: RtcTickBundleEncodePayload<TCmd>,
    config?: TConfig,
  ): Uint8Array;
  encodeRtcPingFrame(payload: RtcPingPayload): Uint8Array;
  encodeRtcPongFrame(payload: RtcPongPayload): Uint8Array;
  encodeRtcCustomFrame(payload: RtcCustomPayload): Uint8Array;
  decodeRtcPeerFrame(bytes: Uint8Array, config?: TConfig): RtcPeerFrame<TCmd>;
  encodeCatchupBundle(
    bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
  ): Uint8Array;
  decodeCatchupBundle(
    bytes: Uint8Array,
  ): RoomCatchupBundle<TConfig, TCmd, TMatchStatus>;
  expandCatchupTickEntries(
    bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
    startAfterTick: number,
  ): CatchupTickEntry<TCmd>[];
  parseJoinRoomResponse(raw: unknown): JoinRoomResponse<TMatchStatus>;
  parseRoomBugBundle(raw: unknown): RoomBugBundle<TSlotLabel>;
  findFirstDivergingSubsystem(
    a: StateDigest,
    b: StateDigest,
  ): {
    readonly name: DigestSubsystemName<TSlotLabel>;
    readonly code: number;
    readonly hashA: number;
    readonly hashB: number;
  } | null;
  getDigestHashForSubsystem(
    digest: StateDigest,
    subsystem: DigestSubsystemName<TSlotLabel>,
  ): number;
}

function resolveDigestLabels<TSlotLabel extends string>(
  custom: DigestSlotLabelsTuple<TSlotLabel> | undefined,
  fallback: DigestSlotLabelsTuple<TSlotLabel>,
): DigestSlotLabelsTuple<TSlotLabel> {
  return custom ?? fallback;
}

export function createLockstepProtocolCodec<
  TConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TCustomS2C = never,
>(
  spec: LockstepProtocolCodecSpec<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    TCustomS2C
  > &
    ([DefaultDigestSlotLabel] extends [TSlotLabel]
      ? { readonly digestSlotLabels?: DigestSlotLabelsTuple<TSlotLabel> }
      : { readonly digestSlotLabels: DigestSlotLabelsTuple<TSlotLabel> }),
): LockstepProtocolCodec<
  TConfig,
  TCmd,
  TSlotLabel,
  TMatchStatus,
  TCustomC2S,
  TCustomS2C
>;
export function createLockstepProtocolCodec<
  TConfig,
  TCmd extends BaseSimCommand,
>(
  spec: LockstepProtocolCodecSpec<
    TConfig,
    TCmd,
    string,
    number,
    unknown,
    unknown
  >,
): LockstepProtocolCodec<
  TConfig,
  TCmd,
  string,
  number,
  unknown,
  unknown
> {
  const maxPlayers = Math.max(
    1,
    Math.min(MAX_SUPPORTED_PLAYERS, Math.trunc(spec.maxPlayers ?? MAX_SUPPORTED_PLAYERS)),
  );
  const wsSubprotocol = spec.wsSubprotocol ?? DEFAULT_WS_SUBPROTOCOL;
  const keepalivePing = spec.keepalivePing ?? DEFAULT_WS_KEEPALIVE_PING;
  const keepalivePong = spec.keepalivePong ?? DEFAULT_WS_KEEPALIVE_PONG;
  const catchupMagic = (spec.catchupMagic ?? LOCKSTEP_CATCHUP_MAGIC) >>> 0;
  const digestSlotLabels = resolveDigestLabels<string>(
    spec.digestSlotLabels,
    DEFAULT_DIGEST_SLOT_LABELS,
  );

  const wsCodecs = createWsFrameCodecs<
    TConfig,
    TCmd,
    string,
    number,
    unknown,
    unknown
  >({
    maxPlayers,
    digestSlotLabels,
    isValidMatchStatus: (raw): raw is number => spec.isValidMatchStatus(raw),
    encodeConfig: (cfg) => spec.encodeConfig(cfg),
    decodeConfig: (bytes) => spec.decodeConfig(bytes),
    encodeCommandPacket: (pkt, cfg) => spec.encodeCommandPacket(pkt, cfg),
    decodeCommandPacket: (bytes, cfg) => spec.decodeCommandPacket(bytes, cfg),
    encodeTickCommands: (cmds, cfg) => spec.encodeTickCommands(cmds, cfg),
    decodeTickCommands: (bytes, tick, cfg) => spec.decodeTickCommands(bytes, tick, cfg),
    ...(spec.decodeCustomClientFrame !== undefined
      ? { decodeCustomClientFrame: spec.decodeCustomClientFrame }
      : {}),
    ...(spec.decodeCustomServerFrame !== undefined
      ? { decodeCustomServerFrame: spec.decodeCustomServerFrame }
      : {}),
  });

  const catchupCodecs = createCatchupBundleCodecs<TConfig, TCmd, number>({
    magic: catchupMagic,
    maxPlayers,
    isValidMatchStatus: (raw): raw is number => spec.isValidMatchStatus(raw),
    encodeConfig: (cfg) => spec.encodeConfig(cfg),
    decodeConfig: (bytes) => spec.decodeConfig(bytes),
    encodeTickCommands: (cmds, cfg) => spec.encodeTickCommands(cmds, cfg),
    decodeTickCommands: (bytes, tick, cfg) => spec.decodeTickCommands(bytes, tick, cfg),
  });

  const rtcCodecs = createRtcFrameCodecs<TConfig, TCmd>({
    maxPlayers,
    encodeTickCommands: (cmds, cfg) => spec.encodeTickCommands(cmds, cfg),
    decodeTickCommands: (bytes, tick, cfg) => spec.decodeTickCommands(bytes, tick, cfg),
  });

  return Object.freeze({
    maxPlayers,
    wsSubprotocol,
    keepalivePing,
    keepalivePong,
    catchupMagic,
    digestSlotLabels,
    isValidMatchStatus: (raw: number): raw is number => spec.isValidMatchStatus(raw),
    encodeConfig: (cfg: TConfig) => spec.encodeConfig(cfg),
    decodeConfig: (bytes: Uint8Array) => spec.decodeConfig(bytes),
    encodeTickCommands: (cmds: readonly TCmd[], cfg?: TConfig) =>
      spec.encodeTickCommands(cmds, cfg),
    decodeTickCommands: (bytes: Uint8Array, tick: number, cfg?: TConfig) =>
      spec.decodeTickCommands(bytes, tick, cfg),
    buildClientWsProtocols: (sessionToken: string) =>
      buildClientWsProtocols(sessionToken, wsSubprotocol),
    encodeClientCommandsFrame: wsCodecs.encodeClientCommandsFrame,
    encodeClientHeartbeatFrame: (hb: ClientHeartbeatPayload<number>) =>
      encodeClientHeartbeatFrame(hb, (raw) => spec.isValidMatchStatus(raw)),
    encodeClientSnapshotUploadFrame,
    encodeClientPauseFrame,
    encodeClientRewindVoteFrame,
    encodeClientRewindCancelFrame,
    encodeClientDismissSafeSpotFrame,
    encodeClientLobbyReadyFrame,
    encodeClientLobbyConfigFrame: wsCodecs.encodeClientLobbyConfigFrame,
    encodeClientLobbyStartFrame,
    encodeClientReturnToLobbyFrame,
    encodeClientClockPingFrame,
    encodeClientRtcSignalFrame: (payload: ClientRtcSignalPayload) =>
      encodeClientRtcSignalFrame(payload, maxPlayers),
    decodeClientWsFrameTagged: wsCodecs.decodeClientWsFrameTagged,
    decodeClientWsFrame: wsCodecs.decodeClientWsFrame,
    encodeServerTickFrame: wsCodecs.encodeServerTickFrame,
    encodeServerWelcomeFrame: wsCodecs.encodeServerWelcomeFrame,
    encodeServerPauseStateFrame: (payload: ServerPauseStatePayload<number>) =>
      encodeServerPauseStateFrame(payload, (raw) => spec.isValidMatchStatus(raw)),
    encodeServerRewindProposalFrame,
    encodeServerRemoteBranchFrame,
    encodeServerPeerRosterFrame,
    encodeServerSafeSpotFrame,
    encodeServerDesyncAlertFrame: wsCodecs.encodeServerDesyncAlertFrame,
    encodeServerErrorFrame,
    encodeServerHashCheckFrame,
    encodeServerPlayerDirectoryFrame: (payload: ServerPlayerDirectoryPayload) =>
      encodeServerPlayerDirectoryFrame(payload, maxPlayers),
    encodeServerPendingCommandsFrame: wsCodecs.encodeServerPendingCommandsFrame,
    encodeServerSafeSpotDismissedFrame,
    encodeServerRoomResetFrame: wsCodecs.encodeServerRoomResetFrame,
    encodeServerLobbyStateFrame,
    encodeServerLobbyConfigFrame: wsCodecs.encodeServerLobbyConfigFrame,
    encodeServerClockPongFrame,
    encodeServerRtcSignalFrame: (payload: ServerRtcSignalPayload) =>
      encodeServerRtcSignalFrame(payload, maxPlayers),
    decodeServerWsFrameTagged: wsCodecs.decodeServerWsFrameTagged,
    decodeServerWsFrame: wsCodecs.decodeServerWsFrame,
    encodeRtcInputBundleFrame: rtcCodecs.encodeRtcInputBundleFrame,
    encodeRtcTickBundleFrame: rtcCodecs.encodeRtcTickBundleFrame,
    encodeRtcPingFrame: rtcCodecs.encodeRtcPingFrame,
    encodeRtcPongFrame: rtcCodecs.encodeRtcPongFrame,
    encodeRtcCustomFrame: rtcCodecs.encodeRtcCustomFrame,
    decodeRtcPeerFrame: rtcCodecs.decodeRtcPeerFrame,
    encodeCatchupBundle: catchupCodecs.encodeCatchupBundle,
    decodeCatchupBundle: catchupCodecs.decodeCatchupBundle,
    expandCatchupTickEntries: catchupCodecs.expandCatchupTickEntries,
    parseJoinRoomResponse: (raw: unknown) =>
      parseJoinRoomResponse(raw, (code): code is number =>
        spec.isValidMatchStatus(code),
      ),
    parseRoomBugBundle: (raw: unknown) => parseRoomBugBundle(raw, digestSlotLabels),
    findFirstDivergingSubsystem: (a: StateDigest, b: StateDigest) =>
      findFirstDivergingSlot(a, b, digestSlotLabels),
    getDigestHashForSubsystem: (
      digest: StateDigest,
      subsystem: DigestSubsystemName<string>,
    ) => getDigestHashForSlotLabel(digest, subsystem, digestSlotLabels),
  });
}
