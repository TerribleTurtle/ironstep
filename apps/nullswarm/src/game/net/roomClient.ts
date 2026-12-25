import {
  LockstepClient,
  createLockstepClientAdapter,
} from '@terribleturtles/ironstep/net';
import type {
  ClientDiagnosticBugBundle as EngineClientDiagnosticBugBundle,
  CreateTabChannelFn,
  ExportedLockstepReplay,
  LockstepClientAdapter,
  LockstepClientState,
  LockstepLobbyState,
  LockstepP2pOptions,
  LockstepSimExportView,
  LockstepSimHost,
  LockstepSimTelemetryView,
  LockstepSyncMode,
  OpenRoomSocketFn,
  RollbackSimHost,
  RoomConnectionPhase,
  RoomFetchFn,
  RoomSocketConnection,
  RoomSocketHandlers,
  TabBroadcastChannel,
} from '@terribleturtles/ironstep/net';
import type {
  PeerLinkState,
  PeerLinkTransport,
  RollbackConfig,
  RollbackNetMetrics,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import { NSWM_REPLAY_CODEC } from '../sim/codec.ts';
import {
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  SIM_VERSION,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from '../sim/config.ts';
import type {
  MatchStatus,
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmDigestSlotLabel,
  StageLayoutId,
} from '../sim/config.ts';
import { exportNswmReplayFromState } from '../sim/replay.ts';
import { NULLSWARM_PROTOCOL_CODEC } from './protocol.ts';
import type { JoinRoomRequest, RewindProposalReason } from './protocol.ts';

export const TAB_SESSION_CHANNEL_NAME = 'nullswarm.room.session.v1' as const;
export const TAB_SESSION_MESSAGE_PREFIX = 'ns_tab_' as const;
export const NULLSWARM_P2P_STORAGE_KEY = 'nullswarm.net.p2p' as const;
export const NULLSWARM_P2P_PRIVACY_NOTICE =
  'Optional 2–4P direct link; shares your IP with squad peers. Auto-falls back to Relay.' as const;

/**
 * Default 30 Hz rollback tuning for Null Swarm co-op:
 * - `maxRollbackFrames: 12` (`400 ms` rewind window at 30 Hz, comfortably covering cross-ocean RTT + jitter)
 * - `inputDelayTicks: 0` initial delay with `autoInputDelay: true` blending `1–3` delay frames at `180–250 ms` RTT
 * - `clockPingIntervalMs: 400` for responsive RTT/jitter convergence
 */
export const NULLSWARM_DEFAULT_ROLLBACK_CONFIG: RollbackConfig = Object.freeze({
  maxRollbackFrames: 12,
  inputDelayTicks: 0,
});
export const NULLSWARM_CLOCK_PING_INTERVAL_MS = 400 as const;

export type {
  CreateTabChannelFn,
  LockstepLobbyState,
  LockstepP2pOptions,
  LockstepSyncMode,
  OpenRoomSocketFn,
  PeerLinkState,
  PeerLinkTransport,
  RollbackConfig,
  RollbackNetMetrics,
  RollbackSimHost,
  RoomConnectionPhase,
  RoomFetchFn,
  RoomSocketConnection,
  RoomSocketHandlers,
  TabBroadcastChannel,
};

export type NullSwarmSimTelemetryView = LockstepSimTelemetryView;
export type NullSwarmSimExportView = LockstepSimExportView<NullSwarmCommand>;
export type NullSwarmSimHost =
  | RollbackSimHost<NullSwarmConfig, NullSwarmCommand>
  | LockstepSimHost<NullSwarmConfig, NullSwarmCommand>;
export type NullSwarmRoomState = LockstepClientState<
  NullSwarmConfig,
  NullSwarmDigestSlotLabel,
  MatchStatus
>;
export type ClientDiagnosticBugBundle =
  EngineClientDiagnosticBugBundle<NullSwarmDigestSlotLabel>;
export type ExportedRoomNswmReplay = ExportedLockstepReplay;

export interface NullSwarmRoomClientOptions {
  readonly baseOrigin?: string;
  readonly fetchFn?: RoomFetchFn;
  readonly openSocketFn?: OpenRoomSocketFn;
  readonly syncMode?: LockstepSyncMode;
  readonly rollback?: RollbackConfig;
  readonly p2p?: boolean | LockstepP2pOptions;
  readonly autoInputDelay?: boolean;
  readonly clockPingIntervalMs?: number;
  readonly jitterBufferTicks?: number;
  readonly tickHz?: number;
  readonly heartbeatIntervalTicks?: number;
  readonly snapshotUploadIntervalTicks?: number;
  readonly autoUploadSnapshots?: boolean;
  readonly readStoredToken?: (roomId: string) => string | null;
  readonly writeStoredToken?: (roomId: string, token: string) => void;
  readonly createTabChannel?: CreateTabChannelFn;
  readonly tabProbeTimeoutMs?: number;
  readonly onStateChange?: (state: NullSwarmRoomState) => void;
  readonly onSessionConfig?: (seed: number, config: NullSwarmConfig) => void;
  readonly onPeerLinkStateChange?: (
    peer: PeerLinkState,
    allPeers: readonly PeerLinkState[],
  ) => void;
  readonly onError?: (message: string) => void;
}

const NULLSWARM_CLIENT_ADAPTER: LockstepClientAdapter<
  NullSwarmConfig,
  NullSwarmCommand,
  NullSwarmDigestSlotLabel,
  MatchStatus
> = createLockstepClientAdapter<
  NullSwarmConfig,
  NullSwarmCommand,
  NullSwarmDigestSlotLabel,
  MatchStatus,
  never
>({
  protocol: NULLSWARM_PROTOCOL_CODEC,
  activeMatchStatus: MATCH_STATUS_ACTIVE,
  clientName: 'NullSwarmRoomClient',
  simVersion: SIM_VERSION,
  defaultTickHz: SIM_TICK_HZ,
  tabChannelName: TAB_SESSION_CHANNEL_NAME,
  tabMessagePrefix: TAB_SESSION_MESSAGE_PREFIX,
  replayCodec: NSWM_REPLAY_CODEC,
  createDefaultConfig: () => createDefaultNullSwarmConfig({ playerCount: 2 }),
  exportReplayFromLocalState: (exported) => exportNswmReplayFromState(exported),
});

/**
 * Null Swarm multiplayer room facade binding `@terribleturtles/ironstep/net` `LockstepClient`
 * to Null Swarm's `30 Hz` `1 B` input-delta codec, Safe-Spots, and `.nswm` replay exports.
 */
export class NullSwarmRoomClient {
  private readonly client: LockstepClient<
    NullSwarmConfig,
    NullSwarmCommand,
    JoinRoomRequest,
    NullSwarmDigestSlotLabel,
    MatchStatus
  >;

  public constructor(
    host: NullSwarmSimHost,
    options: NullSwarmRoomClientOptions = {},
  ) {
    const syncMode: LockstepSyncMode = options.syncMode ?? 'rollback';
    this.client = new LockstepClient(host, NULLSWARM_CLIENT_ADAPTER, {
      syncMode,
      ...(syncMode === 'rollback'
        ? {
            rollback: options.rollback ?? NULLSWARM_DEFAULT_ROLLBACK_CONFIG,
            autoInputDelay: options.autoInputDelay ?? true,
            clockPingIntervalMs:
              options.clockPingIntervalMs ?? NULLSWARM_CLOCK_PING_INTERVAL_MS,
          }
        : {}),
      ...(options.baseOrigin !== undefined ? { baseOrigin: options.baseOrigin } : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.openSocketFn !== undefined
        ? { openSocketFn: options.openSocketFn }
        : {}),
      ...(options.jitterBufferTicks !== undefined
        ? { jitterBufferTicks: options.jitterBufferTicks }
        : {}),
      ...(options.p2p !== undefined ? { p2p: options.p2p } : {}),
      ...(options.tickHz !== undefined ? { tickHz: options.tickHz } : {}),
      ...(options.heartbeatIntervalTicks !== undefined
        ? { heartbeatIntervalTicks: options.heartbeatIntervalTicks }
        : {}),
      ...(options.snapshotUploadIntervalTicks !== undefined
        ? { snapshotUploadIntervalTicks: options.snapshotUploadIntervalTicks }
        : {}),
      ...(options.autoUploadSnapshots !== undefined
        ? { autoUploadSnapshots: options.autoUploadSnapshots }
        : {}),
      ...(options.readStoredToken !== undefined
        ? { readStoredToken: options.readStoredToken }
        : {}),
      ...(options.writeStoredToken !== undefined
        ? { writeStoredToken: options.writeStoredToken }
        : {}),
      ...(options.createTabChannel !== undefined
        ? { createTabChannel: options.createTabChannel }
        : {}),
      ...(options.tabProbeTimeoutMs !== undefined
        ? { tabProbeTimeoutMs: options.tabProbeTimeoutMs }
        : {}),
      ...(options.onStateChange !== undefined
        ? { onStateChange: options.onStateChange }
        : {}),
      ...(options.onSessionConfig !== undefined
        ? { onSessionConfig: options.onSessionConfig }
        : {}),
      ...(options.onPeerLinkStateChange !== undefined
        ? { onPeerLinkStateChange: options.onPeerLinkStateChange }
        : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
  }

  public isConnected(): boolean {
    return this.client.isConnected();
  }

  public isActiveOrConnecting(): boolean {
    return this.client.isActiveOrConnecting();
  }

  public getState(): NullSwarmRoomState {
    return this.client.getState();
  }

  public getRollbackNetMetrics(): RollbackNetMetrics | null {
    return this.client.getRollbackNetMetrics();
  }

  public getPeerLinkStates(): readonly PeerLinkState[] {
    return this.client.getPeerLinkStates();
  }

  public isP2pEnabled(): boolean {
    return this.client.isP2pEnabled();
  }

  public setP2pEnabled(enabled: boolean): void {
    this.client.setP2pEnabled(enabled);
  }

  public hasFullP2pCoverage(): boolean {
    return this.client.hasFullP2pCoverage();
  }

  public async connect(
    roomId: string,
    request: JoinRoomRequest = {},
  ): Promise<NullSwarmRoomState> {
    return this.client.connect(roomId, request);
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
    matchStatus: MatchStatus,
  ): void {
    this.client.notifySimFrame(sessionId, tick, branchId, hashes, matchStatus);
  }

  public notifyConfirmedTick(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: MatchStatus,
  ): void {
    this.client.notifyConfirmedTick(sessionId, tick, branchId, hashes, matchStatus);
  }

  public notifySimError(message: string): boolean {
    return this.client.notifySimError(message);
  }

  public sendInputByte(inputByte: number): boolean {
    if (!this.client.hasActivePlayerSocket()) {
      return false;
    }
    const slot = this.client.getSlot();
    return this.client.sendCommands([
      createInputDeltaCmd(0, 0, slot, inputByte & 0xff),
    ]);
  }

  public sendPause(paused: boolean): boolean {
    return this.client.sendPause(paused);
  }

  public sendLobbyReady(ready: boolean): boolean {
    return this.client.sendLobbyReady(ready);
  }

  public sendLobbyConfig(input: {
    readonly stageLayout: StageLayoutId;
    readonly playerCount: number;
    readonly seed: number;
  }): boolean {
    const config = createDefaultNullSwarmConfig({
      playerCount: input.playerCount,
      stageLayout: input.stageLayout,
    });
    return this.client.sendLobbyConfig({
      seed: input.seed >>> 0,
      config,
    });
  }

  public sendLobbyStart(): boolean {
    return this.client.sendLobbyStart();
  }

  public sendReturnToLobby(): boolean {
    return this.client.sendReturnToLobby();
  }

  public requestRewind(
    targetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): boolean {
    return this.client.requestRewind(targetTick, pause, reason);
  }

  public approvePendingRewind(): boolean {
    return this.client.approvePendingRewind();
  }

  public cancelOrDeclineRewind(): boolean {
    return this.client.cancelOrDeclineRewind();
  }

  public dismissSafeSpot(safeSpotId: number): boolean {
    return this.client.dismissSafeSpot(safeSpotId);
  }

  public async uploadSnapshotNow(): Promise<boolean> {
    return this.client.uploadSnapshotNow();
  }

  public async exportFullReplay(): Promise<ExportedRoomNswmReplay> {
    return this.client.exportFullReplay();
  }

  public async exportDesyncBugBundle(): Promise<ClientDiagnosticBugBundle> {
    return this.client.exportDesyncBugBundle();
  }
}
