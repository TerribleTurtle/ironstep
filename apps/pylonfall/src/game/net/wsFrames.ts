import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import type { LockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import {
  SWARM_CONFIG_BYTE_LENGTH,
  decodeCommandPacket,
  decodeTickCommands,
  encodeCommandPacket,
  encodeTickCommands,
  readSwarmConfigLE,
  writeSwarmConfigLE,
} from '../sim/codec.ts';
import type { SwarmCommandPacket } from '../sim/codec.ts';
import { MAX_PLAYER_COUNT, SWARM_DIGEST_SLOT_LABELS } from '../sim/config.ts';
import type { MatchStatus, SwarmCommand, SwarmSimConfig } from '../sim/config.ts';
import {
  CATCHUP_BUNDLE_MAGIC,
  WS_C2S_CONTINUE_SANDBOX,
  WS_C2S_CURSOR,
  WS_C2S_HOST_RESET,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  WS_S2C_PEER_CURSOR,
  WS_SUBPROTOCOL_V1,
  isValidSwarmMatchStatus,
} from './protocolTypes.ts';
import type {
  ClientCursorPayload,
  ClientHeartbeatPayload,
  ClientHostResetPayload,
  ClientLobbyConfigPayload,
  ClientSnapshotUploadPayload,
  ClientWsFrame,
  PeerCursorTool,
  PylonCustomClientWsFrame,
  PylonCustomServerWsFrame,
  RewindProposalReason,
  ServerDesyncAlertPayload,
  ServerLobbyConfigPayload,
  ServerLobbyStatePayload,
  ServerPauseStatePayload,
  ServerPeerCursorPayload,
  ServerPeerRosterPayload,
  ServerPendingCommandsPayload,
  ServerPlayerDirectoryPayload,
  ServerRemoteBranchPayload,
  ServerRewindProposalPayload,
  ServerRoomResetPayload,
  ServerSafeSpotDismissedPayload,
  ServerSafeSpotPayload,
  ServerWelcomePayload,
  ServerWsFrame,
  SwarmDigestSlotLabel,
} from './protocolTypes.ts';

const CURSOR_TOOL_INSPECT = 0 as const;
const CURSOR_TOOL_PLACE = 1 as const;
const CURSOR_TOOL_REMOVE = 2 as const;
const MIN_CURSOR_COORD = -1 as const;
const MAX_CURSOR_COORD = 4096 as const;

function assertU32Local(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
}

function assertByteRangeLocal(
  value: number,
  min: number,
  max: number,
  label: string,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${label}: ${value}`);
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

function decodePylonCustomClientFrame(
  opcode: number,
  bytes: Uint8Array,
): PylonCustomClientWsFrame | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (opcode) {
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
      return null;
  }
}

function decodePylonCustomServerFrame(
  opcode: number,
  bytes: Uint8Array,
): PylonCustomServerWsFrame | null {
  if (opcode !== WS_S2C_PEER_CURSOR) {
    return null;
  }
  if (bytes.byteLength !== 8) {
    throw new RangeError(`Invalid peerCursor frame length: ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const slot = bytes[1] ?? 0;
  assertByteRangeLocal(slot, 1, MAX_PLAYER_COUNT, 'peerCursor.slot');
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

export const PYLON_PROTOCOL_CODEC: LockstepProtocolCodec<
  SwarmSimConfig,
  SwarmCommand,
  SwarmDigestSlotLabel,
  MatchStatus,
  PylonCustomClientWsFrame,
  PylonCustomServerWsFrame
> = createLockstepProtocolCodec<
  SwarmSimConfig,
  SwarmCommand,
  SwarmDigestSlotLabel,
  MatchStatus,
  PylonCustomClientWsFrame,
  PylonCustomServerWsFrame
>({
  maxPlayers: MAX_PLAYER_COUNT,
  wsSubprotocol: WS_SUBPROTOCOL_V1,
  keepalivePing: WS_KEEPALIVE_PING,
  keepalivePong: WS_KEEPALIVE_PONG,
  catchupMagic: CATCHUP_BUNDLE_MAGIC,
  digestSlotLabels: SWARM_DIGEST_SLOT_LABELS,
  isValidMatchStatus: isValidSwarmMatchStatus,
  encodeConfig: (config) => writeSwarmConfigLE(config),
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== SWARM_CONFIG_BYTE_LENGTH) {
      throw new RangeError(
        `Invalid SwarmSimConfig wire byteLength: expected ${SWARM_CONFIG_BYTE_LENGTH}, got ${bytes.byteLength}`,
      );
    }
    return readSwarmConfigLE(bytes, 0);
  },
  encodeCommandPacket,
  decodeCommandPacket,
  encodeTickCommands,
  decodeTickCommands,
  decodeCustomClientFrame: (opcode, bytes) =>
    decodePylonCustomClientFrame(opcode, bytes),
  decodeCustomServerFrame: (opcode, bytes) =>
    decodePylonCustomServerFrame(opcode, bytes),
});

// --- Client -> Server Binary Frame Encoders & Decoder ---

export function encodeClientCommandsFrame(
  packet: SwarmCommandPacket,
  config?: SwarmSimConfig,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientCommandsFrame(packet, config);
}

export function encodeClientHeartbeatFrame(hb: ClientHeartbeatPayload): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientHeartbeatFrame(hb);
}

export function encodeClientSnapshotUploadFrame(
  upload: ClientSnapshotUploadPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientSnapshotUploadFrame(upload);
}

export function encodeClientPauseFrame(branchId: number, paused: boolean): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientPauseFrame(branchId, paused);
}

export function encodeClientRewindVoteFrame(
  branchId: number,
  targetTick: number,
  pause?: boolean,
  reason?: RewindProposalReason,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientRewindVoteFrame(
    branchId,
    targetTick,
    pause,
    reason,
  );
}

export function encodeClientContinueSandboxFrame(branchId: number): Uint8Array {
  assertU32Local(branchId, 'continueSandbox.branchId');
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_CONTINUE_SANDBOX;
  view.setUint32(1, branchId >>> 0, true);
  return out;
}

export function encodeClientRewindCancelFrame(branchId: number): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientRewindCancelFrame(branchId);
}

export function encodeClientDismissSafeSpotFrame(
  branchId: number,
  safeSpotId: number,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientDismissSafeSpotFrame(branchId, safeSpotId);
}

export function encodeClientHostResetFrame(
  payload: ClientHostResetPayload,
): Uint8Array {
  assertByteRangeLocal(payload.presetId, 0, 255, 'hostReset.presetId');
  assertByteRangeLocal(payload.mapLayoutId, 0, 255, 'hostReset.mapLayoutId');
  assertU32Local(payload.seed, 'hostReset.seed');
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
  assertByteRangeLocal(payload.buildingId, 0, 255, 'cursor.buildingId');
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

export function encodeClientLobbyReadyFrame(
  branchId: number,
  ready: boolean,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientLobbyReadyFrame(branchId, ready);
}

export function encodeClientLobbyConfigFrame(
  payload: ClientLobbyConfigPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientLobbyConfigFrame(payload);
}

export function encodeClientLobbyStartFrame(branchId: number): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientLobbyStartFrame(branchId);
}

export function encodeClientReturnToLobbyFrame(branchId: number): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeClientReturnToLobbyFrame(branchId);
}

export function decodeClientWsFrame(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): ClientWsFrame {
  return PYLON_PROTOCOL_CODEC.decodeClientWsFrame(bytes, config);
}

// --- Server -> Client Binary Frame Encoders & Decoder ---

export function encodeServerTickFrame(
  branchId: number,
  tick: number,
  commands: readonly SwarmCommand[],
  config?: SwarmSimConfig,
): { readonly frame: Uint8Array; readonly commandsBlob: Uint8Array } {
  return PYLON_PROTOCOL_CODEC.encodeServerTickFrame(branchId, tick, commands, config);
}

export function encodeServerWelcomeFrame(welcome: ServerWelcomePayload): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerWelcomeFrame(welcome);
}

export function encodeServerPauseStateFrame(
  payload: ServerPauseStatePayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerPauseStateFrame(payload);
}

export function encodeServerRewindProposalFrame(
  payload: ServerRewindProposalPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerRewindProposalFrame(payload);
}

export function encodeServerRemoteBranchFrame(
  payload: ServerRemoteBranchPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerRemoteBranchFrame(payload);
}

export function encodeServerPeerRosterFrame(
  payload: ServerPeerRosterPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerPeerRosterFrame(payload);
}

export function encodeServerSafeSpotFrame(payload: ServerSafeSpotPayload): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerSafeSpotFrame(payload);
}

export function encodeServerDesyncAlertFrame(
  payload: ServerDesyncAlertPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerDesyncAlertFrame(payload);
}

export function encodeServerErrorFrame(errorCode: number, message: string): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerErrorFrame(errorCode, message);
}

export function encodeServerHashCheckFrame(
  branchId: number,
  tick: number,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerHashCheckFrame(branchId, tick);
}

export function encodeServerPlayerDirectoryFrame(
  payload: ServerPlayerDirectoryPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerPlayerDirectoryFrame(payload);
}

export function encodeServerPendingCommandsFrame(
  payload: ServerPendingCommandsPayload,
  config?: SwarmSimConfig,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerPendingCommandsFrame(payload, config);
}

export function encodeServerPeerCursorFrame(
  payload: ServerPeerCursorPayload,
): Uint8Array {
  assertByteRangeLocal(payload.slot, 1, MAX_PLAYER_COUNT, 'peerCursor.slot');
  assertByteRangeLocal(payload.buildingId, 0, 255, 'peerCursor.buildingId');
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
  return PYLON_PROTOCOL_CODEC.encodeServerSafeSpotDismissedFrame(payload);
}

export function encodeServerRoomResetFrame(
  payload: ServerRoomResetPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerRoomResetFrame(payload);
}

export function encodeServerLobbyStateFrame(
  payload: ServerLobbyStatePayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerLobbyStateFrame(payload);
}

export function encodeServerLobbyConfigFrame(
  payload: ServerLobbyConfigPayload,
): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeServerLobbyConfigFrame(payload);
}

export function decodeServerWsFrame(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): ServerWsFrame {
  return PYLON_PROTOCOL_CODEC.decodeServerWsFrame(bytes, config);
}
