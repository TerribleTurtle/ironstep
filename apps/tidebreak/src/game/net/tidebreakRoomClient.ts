import {
  LockstepClient,
  createLockstepClientAdapter,
} from '@terribleturtles/ironstep/net';
import type {
  LockstepClientAdapter,
  LockstepClientState,
  LockstepSimHost,
  OpenRoomSocketFn,
  RoomFetchFn,
} from '@terribleturtles/ironstep/net';
import type { CatchupSnapshotCompression } from '@terribleturtles/ironstep/protocol';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import { TIDEBREAK_REPLAY_CODEC } from '../sim/codec.ts';
import {
  DEFAULT_COOP_PLAYERS,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  TIDEBREAK_SIM_VERSION,
  TIDEBREAK_TICK_HZ,
  createDefaultTidebreakConfig,
} from '../sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakMatchStatus,
} from '../sim/config.ts';
import {
  TIDEBREAK_NETWORK_PROFILES,
  createImpairedFetchFn,
  createImpairedOpenSocketFn,
} from './impairment.ts';
import type {
  CatchupTransferMetrics,
  TidebreakNetworkProfile,
  TidebreakNetworkProfileId,
} from './impairment.ts';
import {
  TIDEBREAK_PROTOCOL_CODEC,
  TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
} from './protocol.ts';
import type {
  TidebreakDigestSlot,
  TidebreakJoinRoomRequest,
} from './protocol.ts';

export const TIDEBREAK_TAB_CHANNEL_NAME = 'tidebreak.room.session.v1' as const;
export const TIDEBREAK_TAB_MESSAGE_PREFIX = 'tb_tab_' as const;

export type TidebreakRoomState = LockstepClientState<
  TidebreakConfig,
  TidebreakDigestSlot,
  TidebreakMatchStatus
>;

export interface TidebreakRoomClientOptions {
  readonly baseOrigin?: string;
  readonly fetchFn?: RoomFetchFn;
  readonly openSocketFn?: OpenRoomSocketFn;
  readonly lz4Enabled?: boolean;
  readonly networkProfile?: TidebreakNetworkProfileId;
  readonly snapshotUploadIntervalTicks?: number;
  readonly heartbeatIntervalTicks?: number;
  readonly onStateChange?: (state: TidebreakRoomState) => void;
  readonly onSessionConfig?: (seed: number, config: TidebreakConfig) => void;
  readonly onCatchupMeasured?: (metrics: CatchupTransferMetrics) => void;
  readonly onError?: (message: string) => void;
}

const TIDEBREAK_CLIENT_ADAPTER: LockstepClientAdapter<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakDigestSlot,
  TidebreakMatchStatus
> = createLockstepClientAdapter<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakDigestSlot,
  TidebreakMatchStatus,
  never
>({
  protocol: TIDEBREAK_PROTOCOL_CODEC,
  activeMatchStatus: MATCH_ACTIVE,
  clientName: 'TidebreakRoomClient',
  simVersion: TIDEBREAK_SIM_VERSION,
  defaultTickHz: TIDEBREAK_TICK_HZ,
  tabChannelName: TIDEBREAK_TAB_CHANNEL_NAME,
  tabMessagePrefix: TIDEBREAK_TAB_MESSAGE_PREFIX,
  replayCodec: TIDEBREAK_REPLAY_CODEC,
  createDefaultConfig: () =>
    createDefaultTidebreakConfig(
      DEFAULT_UNIT_CAP,
      DEFAULT_GRID_SIZE,
      DEFAULT_COOP_PLAYERS,
    ),
});

export class TidebreakRoomClient {
  private readonly client: LockstepClient<
    TidebreakConfig,
    TidebreakCommand,
    TidebreakJoinRoomRequest,
    TidebreakDigestSlot,
    TidebreakMatchStatus
  >;
  private profile: TidebreakNetworkProfile;
  private lastCatchupMetrics: CatchupTransferMetrics | null = null;
  private nextSeq = 0;

  public constructor(
    host: LockstepSimHost<TidebreakConfig, TidebreakCommand>,
    options: TidebreakRoomClientOptions = {},
  ) {
    this.profile =
      TIDEBREAK_NETWORK_PROFILES[options.networkProfile ?? 'lan'];
    const compression: CatchupSnapshotCompression =
      options.lz4Enabled === false ? 'none' : 'lz4';

    const fetchFn = createImpairedFetchFn({
      getProfile: () => this.profile,
      ...(options.fetchFn !== undefined ? { baseFetch: options.fetchFn } : {}),
      onCatchupMeasured: (metrics) => {
        this.lastCatchupMetrics = metrics;
        options.onCatchupMeasured?.(metrics);
      },
    });
    const openSocketFn = createImpairedOpenSocketFn({
      getProfile: () => this.profile,
      ...(options.openSocketFn !== undefined
        ? { baseOpenSocket: options.openSocketFn }
        : {}),
    });

    this.client = new LockstepClient(host, TIDEBREAK_CLIENT_ADAPTER, {
      syncMode: 'lockstep',
      tickHz: TIDEBREAK_TICK_HZ,
      catchupSnapshotCompression: compression,
      snapshotUploadCompression: compression,
      maxSnapshotBytes: TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
      heartbeatIntervalTicks: options.heartbeatIntervalTicks ?? 10,
      snapshotUploadIntervalTicks: options.snapshotUploadIntervalTicks ?? 40,
      autoUploadSnapshots: true,
      createTabChannel: () => null,
      tabProbeTimeoutMs: 0,
      fetchFn,
      openSocketFn,
      ...(options.baseOrigin !== undefined
        ? { baseOrigin: options.baseOrigin }
        : {}),
      ...(options.onStateChange !== undefined
        ? { onStateChange: options.onStateChange }
        : {}),
      ...(options.onSessionConfig !== undefined
        ? { onSessionConfig: options.onSessionConfig }
        : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
  }

  public getNetworkProfile(): TidebreakNetworkProfile {
    return this.profile;
  }

  public setNetworkProfile(id: TidebreakNetworkProfileId): void {
    this.profile = TIDEBREAK_NETWORK_PROFILES[id];
  }

  public getLastCatchupMetrics(): CatchupTransferMetrics | null {
    return this.lastCatchupMetrics;
  }

  public isConnected(): boolean {
    return this.client.isConnected();
  }

  public isActiveOrConnecting(): boolean {
    return this.client.isActiveOrConnecting();
  }

  public getState(): TidebreakRoomState {
    return this.client.getState();
  }

  public async connect(
    roomId: string,
    request: TidebreakJoinRoomRequest = {},
  ): Promise<TidebreakRoomState> {
    this.lastCatchupMetrics = null;
    return this.client.connect(roomId, {
      playerCount: DEFAULT_COOP_PLAYERS,
      ...request,
    });
  }

  public disconnect(): void {
    this.client.disconnect();
  }

  public dispose(): void {
    this.client.dispose();
  }

  public notifySimFrame(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TidebreakMatchStatus,
  ): void {
    this.client.notifySimFrame(sessionId, tick, branchId, hashes, matchStatus);
  }

  public notifyConfirmedTick(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TidebreakMatchStatus,
  ): void {
    this.client.notifyConfirmedTick(
      sessionId,
      tick,
      branchId,
      hashes,
      matchStatus,
    );
  }

  public notifySimError(message: string): boolean {
    return this.client.notifySimError(message);
  }

  public sendCommand(
    kind: number,
    argA: number,
    argB: number,
    argC: number,
  ): boolean {
    if (!this.client.hasActivePlayerSocket()) {
      return false;
    }
    this.nextSeq = (this.nextSeq + 1) >>> 0;
    return this.client.sendCommands([
      {
        tick: 0,
        seq: this.nextSeq,
        playerId: this.client.getSlot(),
        kind,
        argA,
        argB,
        argC,
      },
    ]);
  }

  public sendPause(paused: boolean): boolean {
    return this.client.sendPause(paused);
  }

  public async uploadSnapshotNow(): Promise<boolean> {
    return this.client.uploadSnapshotNow();
  }
}
