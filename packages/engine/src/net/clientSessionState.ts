import type { BaseSimConfig, ClockMode } from '../sim/types.ts';
import type { RoomSocketConnection } from './browserSocket.ts';

/**
 * Internal live read-only view over `LockstepClient` session state shared across
 * `ClientP2pController` and `ClientCheckpointCoordinator` to avoid duplicating
 * per-field getter lambdas in controller DI bags.
 */
export interface ClientSessionState<
  TConfig extends BaseSimConfig,
  TMatchStatus extends number = number,
> {
  readonly disposed: boolean;
  readonly connected: boolean;
  readonly hydrating: boolean;
  readonly inLobby: boolean;
  readonly paused: boolean;
  readonly socket: RoomSocketConnection | null;
  readonly activePlayerSocket: RoomSocketConnection | null;
  readonly roomId: string | null;
  readonly sessionToken: string | null;
  readonly slot: number;
  readonly spectator: boolean;
  readonly uploaderSlot: number;
  readonly spectatorCount: number;
  readonly branchId: number;
  readonly appliedTick: number;
  readonly connectedMask: number;
  readonly effectivePlayerCount: number;
  readonly config: TConfig;
  readonly matchStatus: TMatchStatus;
  readonly hostClockMode: ClockMode;
  readonly heartbeatIntervalTicks: number;
  readonly snapshotUploadIntervalTicks: number;
}

export type ClientSessionStateReaders<
  TConfig extends BaseSimConfig,
  TMatchStatus extends number = number,
> = {
  readonly [K in keyof ClientSessionState<TConfig, TMatchStatus>]: () => ClientSessionState<
    TConfig,
    TMatchStatus
  >[K];
};

export function createClientSessionState<
  TConfig extends BaseSimConfig,
  TMatchStatus extends number = number,
>(
  read: ClientSessionStateReaders<TConfig, TMatchStatus>,
): ClientSessionState<TConfig, TMatchStatus> {
  return {
    get disposed() {
      return read.disposed();
    },
    get connected() {
      return read.connected();
    },
    get hydrating() {
      return read.hydrating();
    },
    get inLobby() {
      return read.inLobby();
    },
    get paused() {
      return read.paused();
    },
    get socket() {
      return read.socket();
    },
    get activePlayerSocket() {
      return read.activePlayerSocket();
    },
    get roomId() {
      return read.roomId();
    },
    get sessionToken() {
      return read.sessionToken();
    },
    get slot() {
      return read.slot();
    },
    get spectator() {
      return read.spectator();
    },
    get uploaderSlot() {
      return read.uploaderSlot();
    },
    get spectatorCount() {
      return read.spectatorCount();
    },
    get branchId() {
      return read.branchId();
    },
    get appliedTick() {
      return read.appliedTick();
    },
    get connectedMask() {
      return read.connectedMask();
    },
    get effectivePlayerCount() {
      return read.effectivePlayerCount();
    },
    get config() {
      return read.config();
    },
    get matchStatus() {
      return read.matchStatus();
    },
    get hostClockMode() {
      return read.hostClockMode();
    },
    get heartbeatIntervalTicks() {
      return read.heartbeatIntervalTicks();
    },
    get snapshotUploadIntervalTicks() {
      return read.snapshotUploadIntervalTicks();
    },
  };
}
