import {
  WS_ERR_BAD_FRAME,
  WS_ERR_UNAUTHORIZED,
} from '@terribleturtles/ironstep/protocol';
import {
  PYLON_PROTOCOL_CODEC,
  encodeServerPeerCursorFrame,
} from '../src/game/net/protocol.ts';
import type {
  JoinRoomRequest,
  PeerCursorTool,
  PylonCustomClientWsFrame,
  SwarmDigestSlotLabel,
} from '../src/game/net/protocol.ts';
import {
  MAX_COMMANDS_PER_TICK,
  encodeReplayCommandStream,
  swarmConfigsEqual,
} from '../src/game/sim/codec.ts';
import {
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  MATCH_STATUS_ACTIVE,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  SIM_TICK_HZ,
  SIM_VERSION,
} from '../src/game/sim/config.ts';
import type {
  MatchStatus,
  SwarmCommand,
  SwarmSimConfig,
} from '../src/game/sim/config.ts';
import { inspectSnapshotHeader } from '../src/game/sim/swarmSim.ts';
import {
  LockstepRoomDO,
  MAX_PENDING_COMMANDS_BLOB_BYTES,
} from '@terribleturtles/ironstep/cloudflare';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  RoomCustomFrameContext,
  RoomInspectionSummary as EngineRoomInspectionSummary,
  RoomLockstepAdapter,
  SocketAttachment,
  UploadSnapshotRpcResult,
} from '@terribleturtles/ironstep/cloudflare';
import {
  assertValidIngressCommand,
  buildRoomSimConfig,
  encodeBoundedPendingCommandsBlob,
} from './roomHelpers.ts';

export { MAX_PENDING_COMMANDS_BLOB_BYTES, encodeBoundedPendingCommandsBlob };
export type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  SocketAttachment,
  UploadSnapshotRpcResult,
};

export type RoomInspectionSummary = EngineRoomInspectionSummary<
  SwarmDigestSlotLabel,
  MatchStatus
>;

const CURSOR_MIN_RELAY_INTERVAL_MS = 90 as const;

export function mergePylonPausedCommands(
  existingPending: readonly SwarmCommand[],
  incomingStamped: readonly SwarmCommand[],
): { readonly nextPending: readonly SwarmCommand[]; readonly changed: boolean } {
  const candidatePending = existingPending.slice();
  let changed = false;

  for (let i = 0; i < incomingStamped.length; i++) {
    const stamped = incomingStamped[i];
    if (stamped === undefined) continue;

    if (stamped.kind === CMD_REMOVE_BUILDING) {
      const placeIdx = candidatePending.findIndex(
        (p) =>
          p.kind === CMD_PLACE_BUILDING &&
          p.tileX === stamped.tileX &&
          p.tileY === stamped.tileY,
      );
      if (placeIdx !== -1) {
        // Same-tile cancel-on-undo while paused: remove the queued build with 0% credit burn!
        candidatePending.splice(placeIdx, 1);
        changed = true;
        continue;
      }
      const dupRemoveIdx = candidatePending.findIndex(
        (p) =>
          p.kind === CMD_REMOVE_BUILDING &&
          p.tileX === stamped.tileX &&
          p.tileY === stamped.tileY,
      );
      if (dupRemoveIdx !== -1) {
        continue;
      }
    } else if (stamped.kind === CMD_PLACE_BUILDING) {
      const existingPlaceIdx = candidatePending.findIndex(
        (p) =>
          p.kind === CMD_PLACE_BUILDING &&
          p.tileX === stamped.tileX &&
          p.tileY === stamped.tileY,
      );
      if (existingPlaceIdx !== -1) {
        const existing = candidatePending[existingPlaceIdx];
        if (existing !== undefined && existing.arg0 === stamped.arg0) {
          continue;
        }
        candidatePending.splice(existingPlaceIdx, 1);
        candidatePending.push(stamped);
        changed = true;
        continue;
      }
    }

    if (candidatePending.length >= MAX_COMMANDS_PER_TICK) {
      throw new RangeError(
        `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
      );
    }
    candidatePending.push(stamped);
    changed = true;
  }

  return { nextPending: candidatePending, changed };
}

/**
 * Per-DO-instance Pylon Fall adapter factory so ephemeral cursor throttle maps
 * never share mutable state across distinct `RoomDO` instances in one V8 isolate.
 */
export function createPylonLockstepAdapter(): RoomLockstepAdapter<
  SwarmSimConfig,
  SwarmCommand,
  JoinRoomRequest,
  SwarmDigestSlotLabel,
  MatchStatus,
  PylonCustomClientWsFrame,
  WebSocket
> {
  const lastCursorRelayAtMs = new Map<number, number>();
  const activeCursorSlots = new Set<number>();

  function relayPeerCursorEphemeral(
    ctx: RoomCustomFrameContext<SwarmSimConfig, MatchStatus, WebSocket>,
    payload: {
      readonly tool: PeerCursorTool;
      readonly buildingId: number;
      readonly tileX: number;
      readonly tileY: number;
    },
  ): void {
    const slot = ctx.attachment.slot;
    const isLeave =
      payload.tileX < 0 ||
      payload.tileY < 0 ||
      payload.tileX >= ctx.config.width ||
      payload.tileY >= ctx.config.height;
    const now = performance.now();
    const prevAt = lastCursorRelayAtMs.get(slot);
    const withinCooldown =
      prevAt !== undefined && now - prevAt < CURSOR_MIN_RELAY_INTERVAL_MS;

    if (!isLeave) {
      if (withinCooldown) {
        return;
      }
      lastCursorRelayAtMs.set(slot, now);
      activeCursorSlots.add(slot);
    } else {
      const hadActiveCursor = activeCursorSlots.delete(slot);
      if (!hadActiveCursor && withinCooldown) {
        return;
      }
      lastCursorRelayAtMs.set(slot, now);
    }

    ctx.broadcastBinary(
      encodeServerPeerCursorFrame({
        slot,
        tool: isLeave ? 'inspect' : payload.tool,
        buildingId: isLeave ? 0 : payload.buildingId,
        tileX: isLeave ? -1 : payload.tileX,
        tileY: isLeave ? -1 : payload.tileY,
      }),
      ctx.peer,
    );
  }

  return {
    simVersion: SIM_VERSION,
    activeMatchStatus: MATCH_STATUS_ACTIVE,
    defaultTickHz: SIM_TICK_HZ,
    lobbyPolicy: {
      kind: 'countdown',
      firstReadyCountdownMs: 60_000,
      allReadyCountdownMs: 5_000,
      minPlayersForFastCountdown: 2,
      allowHostInstantStart: true,
    },
    protocol: PYLON_PROTOCOL_CODEC,
    createDefaultConfig: () => buildRoomSimConfig(),
    createRoomConfig: (request) =>
      buildRoomSimConfig({
        ...(request.presetId !== undefined ? { presetId: request.presetId } : {}),
        ...(request.mapLayoutId !== undefined
          ? { mapLayoutId: request.mapLayoutId }
          : {}),
        ...(request.playerCount !== undefined
          ? { playerCount: request.playerCount }
          : {}),
        ...(request.allowDebugCommands === true
          ? { rulesFlags: RULE_FLAG_ALLOW_DEBUG_COMMANDS }
          : {}),
      }),
    validateLobbyConfig: (nextConfig, ctx) =>
      buildRoomSimConfig({
        presetId: nextConfig.presetId,
        mapLayoutId: nextConfig.mapLayoutId,
        playerCount: nextConfig.playerCount,
        rulesFlags: ctx.currentConfig.rulesFlags,
      }),
    getPlayerCount: (config) => config.playerCount,
    configsEqual: swarmConfigsEqual,
    stampIngressCommand: (cmd, tick, seq, playerSlot, config) => {
      const stamped: SwarmCommand = {
        tick,
        seq,
        playerId: playerSlot,
        kind: cmd.kind,
        tileX: cmd.tileX | 0,
        tileY: cmd.tileY | 0,
        arg0: cmd.arg0 | 0,
        arg1: cmd.arg1 | 0,
      };
      assertValidIngressCommand(config, stamped);
      return stamped;
    },
    inspectSnapshotHeader: (stateBlob, expectedSimVersion) =>
      inspectSnapshotHeader(stateBlob, expectedSimVersion),
    encodeReplayCommandStream: (commands, config) =>
      encodeReplayCommandStream(commands, config),
    mergePausedCommands: (existingPending, incomingStamped) =>
      mergePylonPausedCommands(existingPending, incomingStamped),
    handleCustomFrame: (frame, ctx) => {
      switch (frame.type) {
        case 'continueSandbox': {
          if (!ctx.requirePlayerRole('Spectators cannot continue sandbox')) {
            return;
          }
          if (frame.branchId !== ctx.branchId) {
            return;
          }
          if (ctx.hasActiveDesync) {
            ctx.sendError(
              WS_ERR_BAD_FRAME,
              'Room is halted due to desync; rewind to recover',
            );
            return;
          }
          if (ctx.matchStatus === MATCH_STATUS_ACTIVE) {
            ctx.sendError(
              WS_ERR_BAD_FRAME,
              'Cannot continue sandbox while match is still active',
            );
            return;
          }
          ctx.enableEndedMatchContinueSync(ctx.attachment.slot);
          return;
        }
        case 'hostReset': {
          if (ctx.attachment.slot !== 1 || ctx.attachment.role !== 'host') {
            ctx.sendError(
              WS_ERR_UNAUTHORIZED,
              'Only the room host can reset the match',
            );
            return;
          }
          const nextConfig = buildRoomSimConfig({
            presetId: frame.presetId,
            mapLayoutId: frame.mapLayoutId,
            playerCount: ctx.config.playerCount,
            rulesFlags: ctx.config.rulesFlags,
          });
          ctx.resetRoomSync({
            actorSlot: ctx.attachment.slot,
            seed: frame.seed,
            config: nextConfig,
            paused: frame.paused,
          });
          return;
        }
        case 'cursor': {
          if (!ctx.requirePlayerRole('Spectators cannot broadcast cursors')) {
            return;
          }
          relayPeerCursorEphemeral(ctx, frame);
          return;
        }
      }
    },
    onPeerDisconnect: (ctx) => {
      lastCursorRelayAtMs.delete(ctx.slot);
      activeCursorSlots.delete(ctx.slot);
      ctx.broadcastBinary(
        encodeServerPeerCursorFrame({
          slot: ctx.slot,
          tool: 'inspect',
          buildingId: 0,
          tileX: -1,
          tileY: -1,
        }),
        ctx.peer,
      );
    },
    onRoomReset: () => {
      activeCursorSlots.clear();
    },
  };
}

export class RoomDO extends LockstepRoomDO<
  Env,
  SwarmSimConfig,
  SwarmCommand,
  JoinRoomRequest,
  SwarmDigestSlotLabel,
  MatchStatus,
  PylonCustomClientWsFrame
> {
  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, createPylonLockstepAdapter());
  }
}
