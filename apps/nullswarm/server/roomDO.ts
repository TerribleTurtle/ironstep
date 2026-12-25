import { LockstepRoomDO } from '@terribleturtles/ironstep/cloudflare';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  RoomInspectionSummary as EngineRoomInspectionSummary,
  RoomLockstepAdapter,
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
  CMD_LAG_SHIELD,
  MATCH_STATUS_ACTIVE,
  MAX_PLAYER_COUNT,
  SIM_TICK_HZ,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
  createLagShieldCmd,
  isValidStageLayout,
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

export function createNullSwarmLockstepAdapter(): RoomLockstepAdapter<
  NullSwarmConfig,
  NullSwarmCommand,
  JoinRoomRequest,
  NullSwarmDigestSlotLabel,
  MatchStatus,
  never,
  WebSocket
> {
  // Authoritative WeakSet of server-minted Lag-Shield commands so clients can never spoof CMD_LAG_SHIELD over WS.
  const serverMintedLagShieldCmds = new WeakSet<NullSwarmCommand>();

  return {
    simVersion: SIM_VERSION,
    activeMatchStatus: MATCH_STATUS_ACTIVE,
    defaultTickHz: SIM_TICK_HZ,
    peerLinkPolicy: 'custom',
    lobbyPolicy: {
      kind: 'countdown',
      firstReadyCountdownMs: 60_000,
      allReadyCountdownMs: 5_000,
      minPlayersForFastCountdown: 2,
      allowHostInstantStart: true,
    },
    protocol: NULLSWARM_PROTOCOL_CODEC,
    createDefaultConfig: () => createDefaultNullSwarmConfig({ playerCount: 2 }),
    createRoomConfig: (request) =>
      createDefaultNullSwarmConfig({
        playerCount: request.playerCount ?? 2,
        stageLayout: request.stageLayout ?? STAGE_LAYOUT_CORRIDOR_H,
      }),
    validateLobbyConfig: (nextConfig) => {
      if (!isValidStageLayout(nextConfig.stageLayout)) {
        throw new RangeError(
          `Invalid stageLayout: ${String(nextConfig.stageLayout)}`,
        );
      }
      if (
        !Number.isInteger(nextConfig.playerCount) ||
        nextConfig.playerCount < 1 ||
        nextConfig.playerCount > MAX_PLAYER_COUNT
      ) {
        throw new RangeError(
          `Invalid playerCount: ${String(nextConfig.playerCount)} (expected 1..${MAX_PLAYER_COUNT})`,
        );
      }
      return createDefaultNullSwarmConfig({
        playerCount: nextConfig.playerCount,
        stageLayout: nextConfig.stageLayout,
      });
    },
    getPlayerCount: (config) => config.playerCount,
    configsEqual: nullSwarmConfigsEqual,
    stampIngressCommand: (cmd, tick, seq, playerSlot, config) => {
      if (cmd.kind === CMD_LAG_SHIELD) {
        if (!serverMintedLagShieldCmds.has(cmd)) {
          throw new Error('disallowed command: CMD_LAG_SHIELD is server-only');
        }
        serverMintedLagShieldCmds.delete(cmd);
        const stamped = createLagShieldCmd(tick, seq, playerSlot, cmd.active);
        assertValidNullSwarmCommand(stamped, config);
        return stamped;
      }
      const stamped = createInputDeltaCmd(tick, seq, playerSlot, cmd.inputByte);
      assertValidNullSwarmCommand(stamped, config);
      return stamped;
    },
    onPeerLinkTransition: (slot, nextState, tick, config) => {
      if (slot < 1 || slot > config.playerCount) {
        return null;
      }
      if (nextState === 'stalled' || nextState === 'disconnected') {
        const cmd = createLagShieldCmd((tick + 1) >>> 0, 0, slot, true);
        serverMintedLagShieldCmds.add(cmd);
        return [cmd];
      }
      if (nextState === 'nominal') {
        const cmd = createLagShieldCmd((tick + 1) >>> 0, 0, slot, false);
        serverMintedLagShieldCmds.add(cmd);
        return [cmd];
      }
      return null;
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
