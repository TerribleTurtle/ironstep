import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import {
  ARENA_CMD_CODEC,
  ARENA_MAX_PLAYERS,
  decodeArenaConfig,
  encodeArenaConfig,
} from './sim/arenaSim.js';
import type { ArenaCmd, ArenaConfig } from './sim/arenaSim.js';

export const ARENA_PROTOCOL = createLockstepProtocolCodec<ArenaConfig, ArenaCmd>({
  maxPlayers: ARENA_MAX_PLAYERS,
  wsSubprotocol: 'ironstep-minimal.v1',
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: encodeArenaConfig,
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== 2) {
      throw new RangeError(`Expected 2-byte arena config, got ${bytes.byteLength}`);
    }
    return decodeArenaConfig(bytes, 0);
  },
  encodeCommandPacket: ARENA_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: ARENA_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: ARENA_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: ARENA_CMD_CODEC.decodeTickCommands,
});
