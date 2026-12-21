import { LockstepRoomDO } from '@terribleturtles/ironstep/cloudflare';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  GameLockstepAdapter,
  RoomInspectionSummary as EngineRoomInspectionSummary,
  UploadSnapshotRpcResult,
} from '@terribleturtles/ironstep/cloudflare';
import { NULLSWARM_PROTOCOL_CODEC } from '../src/game/net/protocol.ts';
import type { JoinRoomRequest } from '../src/game/net/protocol.ts';
import {
  assertValidNullSwarmCommand,
  encodeReplayCommandStream,
  nullSwarmConfigsEqual,
} from '../src/game/sim/codec.ts';
import {
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from '../src/game/sim/config.ts';
import type {
  MatchStatus,
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmDigestSlotLabel,
} from '../src/game/sim/config.ts';
import { inspectNullSwarmSnapshotHeader } from '../src/game/sim/snapshot.ts';

export const NULLSWARM_IP_HASH_SALT_PREFIX = 'nullswarm-ip:' as const;

export type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  UploadSnapshotRpcResult,
};

export type RoomInspectionSummary = EngineRoomInspectionSummary<
  NullSwarmDigestSlotLabel,
  MatchStatus
>;

export function createNullSwarmLockstepAdapter(): GameLockstepAdapter<
  NullSwarmConfig,
  NullSwarmCommand,
  JoinRoomRequest,
  NullSwarmDigestSlotLabel,
  MatchStatus
> {
  return {
    simVersion: SIM_VERSION,
    activeMatchStatus: MATCH_STATUS_ACTIVE,
    defaultTickHz: SIM_TICK_HZ,
    protocol: NULLSWARM_PROTOCOL_CODEC,
    createDefaultConfig: () => createDefaultNullSwarmConfig({ playerCount: 2 }),
    createRoomConfig: (request) =>
      createDefaultNullSwarmConfig({
        playerCount: request.playerCount ?? 2,
        stageLayout: request.stageLayout ?? STAGE_LAYOUT_CORRIDOR_H,
      }),
    getPlayerCount: (config) => config.playerCount,
    configsEqual: nullSwarmConfigsEqual,
    stampIngressCommand: (cmd, tick, seq, playerSlot, config) => {
      const stamped = createInputDeltaCmd(tick, seq, playerSlot, cmd.inputByte);
      assertValidNullSwarmCommand(stamped, config);
      return stamped;
    },
    inspectSnapshotHeader: (stateBlob, expectedSimVersion) =>
      inspectNullSwarmSnapshotHeader(stateBlob, expectedSimVersion),
    encodeReplayCommandStream: (commands, config) =>
      encodeReplayCommandStream(commands, config),
  };
}

export class RoomDO extends LockstepRoomDO<
  Env,
  NullSwarmConfig,
  NullSwarmCommand,
  JoinRoomRequest,
  NullSwarmDigestSlotLabel,
  MatchStatus
> {
  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, createNullSwarmLockstepAdapter());
  }
}
