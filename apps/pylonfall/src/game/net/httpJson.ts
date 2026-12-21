import { parseBaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import { isPlainRecord } from './protocolTypes.ts';
import type {
  JoinRoomRequest,
  JoinRoomResponse,
  RoomBugBundle,
} from './protocolTypes.ts';
import { PYLON_PROTOCOL_CODEC } from './wsFrames.ts';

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

export function parseRoomBugBundle(raw: unknown): RoomBugBundle {
  return PYLON_PROTOCOL_CODEC.parseRoomBugBundle(raw);
}
