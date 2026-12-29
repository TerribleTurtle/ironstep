import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import {
  ROOM_CMD_CODEC,
  ROOM_MAX_PLAYERS,
  decodeRoomConfig,
  encodeRoomConfig,
} from './sim/roomSim.ts';
import type { RoomStarterCmd, RoomStarterConfig } from './sim/roomSim.ts';

export const ROOM_STARTER_PROTOCOL = createLockstepProtocolCodec<
  RoomStarterConfig,
  RoomStarterCmd
>({
  maxPlayers: ROOM_MAX_PLAYERS,
  wsSubprotocol: 'ironstep-cf-starter.v1',
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: encodeRoomConfig,
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== 2) {
      throw new RangeError(`Expected 2-byte room config, got ${bytes.byteLength}`);
    }
    return decodeRoomConfig(bytes, 0);
  },
  encodeCommandPacket: ROOM_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: ROOM_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: ROOM_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: ROOM_CMD_CODEC.decodeTickCommands,
});
