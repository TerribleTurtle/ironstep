import { LockstepRoomDO } from '@terribleturtles/ironstep/cloudflare';
import type { RoomLockstepAdapter } from '@terribleturtles/ironstep/cloudflare';
import { LOCKSTEP_MATCH_ACTIVE } from '@terribleturtles/ironstep/protocol';
import type { BaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import { ROOM_STARTER_PROTOCOL } from '../src/protocol.ts';
import {
  DEFAULT_ROOM_STARTER_CONFIG,
  ROOM_CMD_CODEC,
  ROOM_SIM_VERSION,
  ROOM_TICK_HZ,
  inspectRoomSnapshotHeader,
} from '../src/sim/roomSim.ts';
import type { RoomStarterCmd, RoomStarterConfig } from '../src/sim/roomSim.ts';
import type { StarterEnv } from './env.ts';

export const STARTER_IP_HASH_SALT_PREFIX = 'ironstep-cf-starter-ip:' as const;

export function createStarterLockstepAdapter(): RoomLockstepAdapter<
  RoomStarterConfig,
  RoomStarterCmd,
  BaseJoinRoomRequest
> {
  return {
    simVersion: ROOM_SIM_VERSION,
    activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
    defaultTickHz: ROOM_TICK_HZ,
    protocol: ROOM_STARTER_PROTOCOL,
    createDefaultConfig: () => DEFAULT_ROOM_STARTER_CONFIG,
    createRoomConfig: (req) => ({
      tickHz: ROOM_TICK_HZ,
      playerCount: req.playerCount ?? 2,
    }),
    getPlayerCount: (cfg) => cfg.playerCount,
    configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
    stampIngressCommand: (cmd, tick, seq, slot) => ({
      tick,
      seq,
      playerId: slot,
      kind: cmd.kind,
      mask: cmd.mask,
    }),
    inspectSnapshotHeader: inspectRoomSnapshotHeader,
    encodeReplayCommandStream: ROOM_CMD_CODEC.encodeReplayCommandStream,
  };
}

export class RoomDO extends LockstepRoomDO<
  StarterEnv,
  RoomStarterConfig,
  RoomStarterCmd,
  BaseJoinRoomRequest
> {
  public constructor(ctx: DurableObjectState, env: StarterEnv) {
    super(ctx, env, createStarterLockstepAdapter());
  }
}
