import {
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '@terribleturtles/ironstep/protocol';
import type {
  BaseJoinRoomRequest,
  JoinRoomResponse as EngineJoinRoomResponse,
  LockstepProtocolCodec,
  RoomCatchupBundle as EngineRoomCatchupBundle,
} from '@terribleturtles/ironstep/protocol';
import {
  TIDEBREAK_CMD_CODEC,
  TIDEBREAK_CONFIG_WIRE_BYTES,
  decodeTidebreakConfig,
  encodeTidebreakConfig,
} from '../sim/codec.ts';
import {
  DEFAULT_UNIT_CAP,
  MAX_GRID_SIZE,
  MAX_TIDEBREAK_PLAYERS,
  MAX_UNIT_CAP,
  MIN_GRID_SIZE,
  MIN_UNIT_CAP,
  TIDEBREAK_DIGEST_LABELS,
  TIDEBREAK_TICK_HZ,
  isValidTidebreakMatchStatus,
} from '../sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakMatchStatus,
} from '../sim/config.ts';

export const TIDEBREAK_WS_SUBPROTOCOL = 'tidebreak.v1' as const;
export const TIDEBREAK_WS_KEEPALIVE_PING = 'TB_PING' as const;
export const TIDEBREAK_WS_KEEPALIVE_PONG = 'TB_PONG' as const;
/** Catch-up bundle magic "TBCB" (Tidebreak Catchup Bundle) in little-endian u32. */
export const TIDEBREAK_CATCHUP_MAGIC = 0x42434254 as const;
/** Room raw snapshot cap (8 MiB covers 50k ~2.26 MiB and 100k ~4.26 MiB via chunked upload). */
export const TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export type TidebreakDigestSlot = (typeof TIDEBREAK_DIGEST_LABELS)[number];
export type TidebreakJoinRoomResponse = EngineJoinRoomResponse<TidebreakMatchStatus>;
export type TidebreakCatchupBundle = EngineRoomCatchupBundle<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakMatchStatus
>;

export interface TidebreakJoinRoomRequest extends BaseJoinRoomRequest {
  readonly gridSize?: number;
  readonly maxUnits?: number;
  readonly initialUnits?: number;
  readonly tickHz?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalInt(
  raw: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  if (!(key in raw) || raw[key] === undefined) {
    return undefined;
  }
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${key}: ${String(value)} (expected integer ${min}..${max})`);
  }
  return value;
}

export function parseTidebreakJoinRoomRequest(rawBody: unknown): TidebreakJoinRoomRequest {
  const base = parseBaseJoinRoomRequest(rawBody);
  if (
    base.playerCount !== undefined &&
    (base.playerCount < 1 || base.playerCount > MAX_TIDEBREAK_PLAYERS)
  ) {
    throw new RangeError(
      `Invalid playerCount: ${base.playerCount} (expected 1..${MAX_TIDEBREAK_PLAYERS})`,
    );
  }
  if (!isPlainRecord(rawBody)) {
    return base;
  }
  const gridSize = parseOptionalInt(rawBody, 'gridSize', MIN_GRID_SIZE, MAX_GRID_SIZE);
  const maxUnits = parseOptionalInt(rawBody, 'maxUnits', MIN_UNIT_CAP, MAX_UNIT_CAP);
  const initialUnits = parseOptionalInt(
    rawBody,
    'initialUnits',
    0,
    maxUnits ?? DEFAULT_UNIT_CAP,
  );
  const tickHz = parseOptionalInt(rawBody, 'tickHz', TIDEBREAK_TICK_HZ, TIDEBREAK_TICK_HZ);
  return {
    ...base,
    ...(gridSize !== undefined ? { gridSize } : {}),
    ...(maxUnits !== undefined ? { maxUnits } : {}),
    ...(initialUnits !== undefined ? { initialUnits } : {}),
    ...(tickHz !== undefined ? { tickHz } : {}),
  };
}

export const TIDEBREAK_PROTOCOL_CODEC: LockstepProtocolCodec<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakDigestSlot,
  TidebreakMatchStatus
> = createLockstepProtocolCodec<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakDigestSlot,
  TidebreakMatchStatus
>({
  maxPlayers: MAX_TIDEBREAK_PLAYERS,
  wsSubprotocol: TIDEBREAK_WS_SUBPROTOCOL,
  keepalivePing: TIDEBREAK_WS_KEEPALIVE_PING,
  keepalivePong: TIDEBREAK_WS_KEEPALIVE_PONG,
  catchupMagic: TIDEBREAK_CATCHUP_MAGIC,
  digestSlotLabels: TIDEBREAK_DIGEST_LABELS,
  isValidMatchStatus: isValidTidebreakMatchStatus,
  encodeConfig: encodeTidebreakConfig,
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== TIDEBREAK_CONFIG_WIRE_BYTES) {
      throw new RangeError(
        `Expected ${TIDEBREAK_CONFIG_WIRE_BYTES} B TidebreakConfig, got ${bytes.byteLength}`,
      );
    }
    return decodeTidebreakConfig(bytes, 0);
  },
  encodeCommandPacket: TIDEBREAK_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: TIDEBREAK_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: TIDEBREAK_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: TIDEBREAK_CMD_CODEC.decodeTickCommands,
});
