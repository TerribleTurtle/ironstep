import {
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '@terribleturtles/ironstep/protocol';

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
import type {
  BaseJoinRoomRequest,
  CatchupTickEntry as EngineCatchupTickEntry,
  CoreClientWsFrame,
  CoreServerWsFrame,
  DigestSubsystemName,
  JoinRoomResponse as EngineJoinRoomResponse,
  LockstepProtocolCodec,
  RoomBugBundle as EngineRoomBugBundle,
  RoomCatchupBundle as EngineRoomCatchupBundle,
} from '@terribleturtles/ironstep/protocol';
import {
  SWARM_CONFIG_BYTE_LENGTH,
  decodeCommandPacket,
  decodeTickCommands,
  encodeCommandPacket,
  encodeTickCommands,
  readSwarmConfigLE,
  writeSwarmConfigLE,
} from '../sim/codec.ts';
import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
  SWARM_DIGEST_SLOT_LABELS,
} from '../sim/config.ts';
import type { MatchStatus, SwarmCommand, SwarmSimConfig } from '../sim/config.ts';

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
export type RoomBugBundle = EngineRoomBugBundle<SwarmDigestSlotLabel>;

const CURSOR_TOOL_INSPECT = 0 as const;
const CURSOR_TOOL_PLACE = 1 as const;
const CURSOR_TOOL_REMOVE = 2 as const;
const MIN_CURSOR_COORD = -1 as const;
const MAX_CURSOR_COORD = 4096 as const;

export function isValidSwarmMatchStatus(raw: number): raw is MatchStatus {
  return (
    raw === MATCH_STATUS_ACTIVE ||
    raw === MATCH_STATUS_VICTORY ||
    raw === MATCH_STATUS_DEFEAT
  );
}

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

// --- Pylon Fall Custom Extension Binary Frame Encoders ---

export function encodeClientContinueSandboxFrame(branchId: number): Uint8Array {
  assertU32Local(branchId, 'continueSandbox.branchId');
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = WS_C2S_CONTINUE_SANDBOX;
  view.setUint32(1, branchId >>> 0, true);
  return out;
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

// --- Pylon Fall HTTP JSON Parsers ---

export function parseJoinRoomRequest(raw: unknown): JoinRoomRequest {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const base = parseBaseJoinRoomRequest(raw);
  const presetId =
    typeof raw['presetId'] === 'number' && Number.isInteger(raw['presetId'])
      ? raw['presetId']
      : undefined;
  const mapLayoutId =
    typeof raw['mapLayoutId'] === 'number' && Number.isInteger(raw['mapLayoutId'])
      ? raw['mapLayoutId']
      : undefined;
  const allowDebugCommands =
    typeof raw['allowDebugCommands'] === 'boolean'
      ? raw['allowDebugCommands']
      : undefined;

  return {
    ...base,
    ...(presetId !== undefined ? { presetId } : {}),
    ...(mapLayoutId !== undefined ? { mapLayoutId } : {}),
    ...(allowDebugCommands !== undefined ? { allowDebugCommands } : {}),
  };
}

export function parseJoinRoomResponse(raw: unknown): JoinRoomResponse {
  return PYLON_PROTOCOL_CODEC.parseJoinRoomResponse(raw);
}
