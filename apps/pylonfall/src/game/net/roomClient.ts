import { LockstepClient } from '@terribleturtles/ironstep/net';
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
  OpenRoomSocketFn,
  RoomConnectionPhase,
  RoomFetchFn,
  RoomSocketConnection,
  RoomSocketHandlers,
  TabBroadcastChannel,
} from '@terribleturtles/ironstep/net';
import type { RewindProposalReason } from '@terribleturtles/ironstep/protocol';
import type {
  PeerLinkState,
  PeerLinkTransport,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import { SWMR_REPLAY_CODEC } from '../sim/codec.ts';
import {
  MATCH_STATUS_ACTIVE,
  MAX_PLAYER_COUNT,
  PRESET_STANDARD,
  SIM_TICK_HZ,
  SIM_VERSION,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  getPresetConfig,
} from '../sim/config.ts';
import type {
  MapLayoutId,
  MatchStatus,
  PlaceableBuildingId,
  PresetId,
  SwarmCommand,
  SwarmSimConfig,
} from '../sim/config.ts';
import { exportSwmrReplayFromState } from '../sim/replay.ts';
import type {
  BlueprintToolMode,
  PendingBlueprint,
  PlacementFlashEvent,
  TeammateCursorState,
} from './overlayTypes.ts';
import {
  PYLON_PROTOCOL_CODEC,
  WS_C2S_CURSOR,
  encodeClientContinueSandboxFrame,
  encodeClientCursorFrame,
  encodeClientHostResetFrame,
} from './protocol.ts';
import type {
  ClientHostResetPayload,
  JoinRoomRequest,
  PeerCursorTool,
  PylonCustomServerWsFrame,
  SwarmDigestSlotLabel,
} from './protocol.ts';
import { RoomOverlays } from './roomOverlays.ts';

export const TAB_SESSION_CHANNEL_NAME = 'pylonfall.room.tabs.v1' as const;
export const TAB_SESSION_MESSAGE_PREFIX = 'pf' as const;
export const PYLONFALL_P2P_STORAGE_KEY = 'pylonfall.net.p2p' as const;
export const PYLONFALL_P2P_MAX_PLAYERS = 4 as const;
export const PYLONFALL_P2P_PRIVACY_NOTICE =
  'Optional 2–4P direct link; shares your IP with squad peers. Auto-falls back to Relay.' as const;

export type PylonNetTransportMode = 'relay' | 'p2p' | 'mixed';
export type PylonP2pClampReason = 'spectator' | 'team_size' | null;

export interface PylonNetTransportSummary {
  readonly mode: PylonNetTransportMode;
  readonly label: string;
  readonly title: string;
  readonly clampedReason: PylonP2pClampReason;
  readonly p2pPeerCount: number;
  readonly remotePeerCount: number;
  readonly maxRttMs: number;
}

/**
 * Resolves Pylon Fall's opt-in P2P preference (off by default):
 * `?p2p=1` / `?p2p=true` forces on for the session, `?p2p=0` / `?p2p=false` forces off,
 * otherwise reads persisted `localStorage` `'pylonfall.net.p2p' === '1'`.
 */
export function resolvePylonP2pPreference(
  search: string,
  storedValue: string | null,
): boolean {
  try {
    const raw = new URLSearchParams(search).get('p2p');
    if (raw !== null) {
      const norm = raw.trim().toLowerCase();
      if (norm === '1' || norm === 'true') return true;
      if (norm === '0' || norm === 'false') return false;
    }
  } catch {
    // Ignore malformed query string
  }
  return storedValue === '1';
}

export function summarizePylonNetTransport(
  coopState: RoomClientState | undefined,
  peerLinks: readonly PeerLinkState[],
  p2pEnabled: boolean,
): PylonNetTransportSummary {
  if (coopState === undefined || coopState.phase !== 'connected') {
    return {
      mode: 'relay',
      label: 'RELAY',
      title: 'Co-op WebSocket Relay',
      clampedReason: null,
      p2pPeerCount: 0,
      remotePeerCount: 0,
      maxRttMs: 0,
    };
  }
  if (coopState.role === 'spectator') {
    return {
      mode: 'relay',
      label: 'RELAY',
      title: 'Spectators always use WS Relay',
      clampedReason: 'spectator',
      p2pPeerCount: 0,
      remotePeerCount: 0,
      maxRttMs: 0,
    };
  }
  if (coopState.config.playerCount > PYLONFALL_P2P_MAX_PLAYERS) {
    return {
      mode: 'relay',
      label: 'RELAY',
      title: 'Auto-Relay for 5–8P rooms (Direct P2P supports 2–4P)',
      clampedReason: 'team_size',
      p2pPeerCount: 0,
      remotePeerCount: 0,
      maxRttMs: 0,
    };
  }

  let remotePeerCount = 0;
  let p2pPeerCount = 0;
  let maxRttMs = 0;
  for (let i = 0; i < peerLinks.length; i++) {
    const link = peerLinks[i];
    if (link === undefined || link.slot === coopState.slot || !link.connected) {
      continue;
    }
    remotePeerCount++;
    if (link.transport === 'p2p') {
      p2pPeerCount++;
      if (Number.isFinite(link.rttMs) && link.rttMs > maxRttMs) {
        maxRttMs = link.rttMs;
      }
    }
  }

  if (p2pEnabled && p2pPeerCount > 0) {
    const rttSuffix = maxRttMs > 0 ? ` · ${Math.round(maxRttMs)} ms RTT` : '';
    if (p2pPeerCount >= remotePeerCount) {
      return {
        mode: 'p2p',
        label: 'P2P',
        title: `Direct P2P DataChannel active${rttSuffix} (WS authoritative)`,
        clampedReason: null,
        p2pPeerCount,
        remotePeerCount,
        maxRttMs,
      };
    }
    return {
      mode: 'mixed',
      label: 'P2P · MIX',
      title: `Direct P2P (${p2pPeerCount}/${remotePeerCount} peers${rttSuffix}; others on WS Relay)`,
      clampedReason: null,
      p2pPeerCount,
      remotePeerCount,
      maxRttMs,
    };
  }

  return {
    mode: 'relay',
    label: 'RELAY',
    title: p2pEnabled
      ? 'WS Relay active (waiting for mutual P2P or NAT fallback)'
      : 'WS Relay active (Direct P2P disabled)',
    clampedReason: null,
    p2pPeerCount: 0,
    remotePeerCount,
    maxRttMs: 0,
  };
}

export type {
  BlueprintToolMode,
  PendingBlueprint,
  PlacementFlashEvent,
  TeammateCursorState,
} from './overlayTypes.ts';
export type {
  OpenRoomSocketFn,
  RoomFetchFn,
  RoomSocketConnection,
  RoomSocketHandlers,
};
export type {
  CreateTabChannelFn,
  TabBroadcastChannel,
};
export type {
  LockstepLobbyState,
  LockstepP2pOptions,
  PeerLinkState,
  PeerLinkTransport,
  RoomConnectionPhase,
};

export type RoomSimTelemetryView = LockstepSimTelemetryView;
export type RoomSimExportView = LockstepSimExportView<SwarmCommand>;
export type RoomSimHost = LockstepSimHost<SwarmSimConfig, SwarmCommand>;
export type RoomClientState = LockstepClientState<
  SwarmSimConfig,
  SwarmDigestSlotLabel,
  MatchStatus
>;
export type ClientDiagnosticBugBundle =
  EngineClientDiagnosticBugBundle<SwarmDigestSlotLabel>;
export type ExportedRoomSwmrReplay = ExportedLockstepReplay;

export interface RoomClientOptions {
  readonly baseOrigin?: string;
  readonly fetchFn?: RoomFetchFn;
  readonly openSocketFn?: OpenRoomSocketFn;
  readonly p2p?: boolean | LockstepP2pOptions;
  readonly jitterBufferTicks?: number;
  readonly tickHz?: number;
  readonly heartbeatIntervalTicks?: number;
  readonly snapshotUploadIntervalTicks?: number;
  readonly autoUploadSnapshots?: boolean;
  readonly readStoredToken?: (roomId: string) => string | null;
  readonly writeStoredToken?: (roomId: string, token: string) => void;
  readonly createTabChannel?: CreateTabChannelFn;
  readonly tabProbeTimeoutMs?: number;
  readonly cursorThrottleMs?: number;
  readonly onStateChange?: (state: RoomClientState) => void;
  readonly onPendingBlueprintsChange?: (
    blueprints: readonly PendingBlueprint[],
  ) => void;
  readonly onTeammateCursorsChange?: (
    cursors: readonly TeammateCursorState[],
  ) => void;
  readonly onPlacementFlashes?: (
    flashes: readonly PlacementFlashEvent[],
  ) => void;
  readonly onSessionConfig?: (seed: number, config: SwarmSimConfig) => void;
  readonly onPeerLinkStateChange?: (
    peer: PeerLinkState,
    allPeers: readonly PeerLinkState[],
  ) => void;
  readonly onError?: (message: string) => void;
}

const PYLON_CLIENT_ADAPTER: LockstepClientAdapter<
  SwarmSimConfig,
  SwarmCommand,
  SwarmDigestSlotLabel,
  MatchStatus,
  PylonCustomServerWsFrame
> = {
  protocol: PYLON_PROTOCOL_CODEC,
  activeMatchStatus: MATCH_STATUS_ACTIVE,
  clientName: 'RoomClient',
  simVersion: SIM_VERSION,
  defaultTickHz: SIM_TICK_HZ,
  tabChannelName: TAB_SESSION_CHANNEL_NAME,
  tabMessagePrefix: TAB_SESSION_MESSAGE_PREFIX,
  replayCodec: SWMR_REPLAY_CODEC,
  createDefaultConfig: () => getPresetConfig(PRESET_STANDARD),
  exportReplayFromLocalState: (exported) => exportSwmrReplayFromState(exported),
};

/**
 * Pylon Fall multiplayer room facade binding generic `LockstepClient` (`@terribleturtles/ironstep/net`)
 * to render-only `RoomOverlays` (pending blueprint ghosts, teammate tile cursors, and
 * placement flashes) plus Pylon Fall's custom sandbox-continue, host-reset, and `.swmr` exports.
 */
export class RoomClient {
  private readonly client: LockstepClient<
    SwarmSimConfig,
    SwarmCommand,
    JoinRoomRequest,
    SwarmDigestSlotLabel,
    MatchStatus,
    PylonCustomServerWsFrame
  >;
  private readonly overlays: RoomOverlays;

  public constructor(host: RoomSimHost, options: RoomClientOptions = {}) {
    this.overlays = new RoomOverlays({
      cursorThrottleMs: options.cursorThrottleMs,
      resolvePlayerName: (slot) => this.client.resolvePlayerName(slot),
      dispatchCursorFrame: (payload) => {
        const encoded = encodeClientCursorFrame(payload);
        if (
          this.client.hasFullP2pCoverage() &&
          this.client.sendCustomPeerFrame(WS_C2S_CURSOR, encoded)
        ) {
          return true;
        }
        return this.client.sendCustomPlayerFrame(encoded);
      },
      onPendingBlueprintsChange: options.onPendingBlueprintsChange,
      onTeammateCursorsChange: options.onTeammateCursorsChange,
      onPlacementFlashes: options.onPlacementFlashes,
    });

    this.client = new LockstepClient<
      SwarmSimConfig,
      SwarmCommand,
      JoinRoomRequest,
      SwarmDigestSlotLabel,
      MatchStatus,
      PylonCustomServerWsFrame
    >(host, PYLON_CLIENT_ADAPTER, {
      baseOrigin: options.baseOrigin,
      fetchFn: options.fetchFn,
      openSocketFn: options.openSocketFn,
      p2p: options.p2p,
      jitterBufferTicks: options.jitterBufferTicks,
      tickHz: options.tickHz,
      heartbeatIntervalTicks: options.heartbeatIntervalTicks,
      snapshotUploadIntervalTicks: options.snapshotUploadIntervalTicks,
      autoUploadSnapshots: options.autoUploadSnapshots,
      readStoredToken: options.readStoredToken,
      writeStoredToken: options.writeStoredToken,
      createTabChannel: options.createTabChannel,
      tabProbeTimeoutMs: options.tabProbeTimeoutMs,
      onStateChange: options.onStateChange,
      onSessionConfig: options.onSessionConfig,
      onPeerLinkStateChange: options.onPeerLinkStateChange,
      onError: options.onError,
      onDrainedTickCommands: (commands) => {
        this.overlays.handleDrainedTickCommands(commands);
      },
      onSimFrameApplied: (appliedTick) => {
        this.overlays.pruneExpiredBlueprints(appliedTick);
      },
      onAuthoritativePausedCommands: (commands, appliedTick) => {
        this.overlays.applyAuthoritativePausedCommands(commands, appliedTick);
      },
      onPauseTransition: (paused, appliedTick) => {
        if (!paused) {
          this.overlays.promotePausedBlueprintsForLiveDrain(appliedTick);
        }
      },
      onPlayerDirectoryUpdated: () => {
        this.overlays.refreshDisplayNames();
      },
      onClearOverlays: (scope) => {
        if (scope === 'pending_only') {
          this.overlays.clearPendingBlueprints();
        } else if (scope === 'hydration') {
          this.overlays.clearPendingBlueprints();
          this.overlays.clearTeammateCursors();
        } else {
          this.overlays.clearAll();
        }
      },
      onCustomServerFrame: (frame, state) => {
        if (frame.type === 'peerCursor') {
          this.overlays.applyPeerCursor(
            frame,
            state.slot,
            state.config.width,
            state.config.height,
          );
        }
      },
      onPeerInputHint: (senderSlot, tick, commands) => {
        this.overlays.applyPeerInputHints(
          senderSlot,
          tick,
          commands,
          this.client.getSlot(),
          this.client.getAppliedTick(),
        );
      },
      onPeerDemoted: (senderSlot) => {
        this.overlays.clearPeerPendingBlueprints(senderSlot);
      },
      onCustomPeerFrame: (senderSlot, customOpcode, payload, state) => {
        if (customOpcode !== WS_C2S_CURSOR) {
          return;
        }
        try {
          const decoded = PYLON_PROTOCOL_CODEC.decodeClientWsFrame(
            payload,
            state.config,
          );
          if (decoded.type === 'cursor') {
            this.overlays.applyPeerCursor(
              {
                slot: senderSlot,
                tool: decoded.tool,
                buildingId: decoded.buildingId,
                tileX: decoded.tileX,
                tileY: decoded.tileY,
              },
              state.slot,
              state.config.width,
              state.config.height,
            );
          }
        } catch {
          // Ignore malformed P2P custom cursor frame
        }
      },
    });
  }

  public isConnected(): boolean {
    return this.client.isConnected();
  }

  public isActiveOrConnecting(): boolean {
    return this.client.isActiveOrConnecting();
  }

  public getSessionToken(): string | null {
    return this.client.getSessionToken();
  }

  public getPendingBlueprints(): readonly PendingBlueprint[] {
    return this.overlays.getPendingBlueprints();
  }

  public getTeammateCursors(): readonly TeammateCursorState[] {
    return this.overlays.getTeammateCursors();
  }

  public resolvePlayerName(slot: number): string {
    return this.client.resolvePlayerName(slot);
  }

  public getState(): RoomClientState {
    return this.client.getState();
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

  public getPeerLinkStates(): readonly PeerLinkState[] {
    return this.client.getPeerLinkStates();
  }

  public connect(
    rawRoomId: string,
    joinOptions: JoinRoomRequest = {},
  ): Promise<RoomClientState> {
    return this.client.connect(rawRoomId, joinOptions);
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

  public notifySimError(message: string): boolean {
    return this.client.notifySimError(message);
  }

  public sendTileAction(
    tool: BlueprintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ): boolean {
    if (!this.client.hasActivePlayerSocket()) {
      return false;
    }

    const slot = this.client.getSlot();
    const cmd =
      tool === 'place'
        ? createPlaceBuildingCmd(0, 0, slot, tileX, tileY, buildingId)
        : createRemoveBuildingCmd(0, 0, slot, tileX, tileY);

    this.overlays.recordLocalTileAction(
      tool,
      tileX,
      tileY,
      buildingId,
      slot,
      this.client.isPaused(),
      this.client.getAppliedTick(),
    );

    return this.client.sendCommands([cmd]);
  }

  public sendCommands(commands: readonly SwarmCommand[]): boolean {
    return this.client.sendCommands(commands);
  }

  public sendPause(paused: boolean): boolean {
    return this.client.sendPause(paused);
  }

  public sendLobbyReady(ready: boolean): boolean {
    return this.client.sendLobbyReady(ready);
  }

  public sendLobbyConfig(input: {
    readonly presetId: PresetId;
    readonly mapLayoutId: MapLayoutId;
    readonly playerCount: number;
    readonly seed: number;
  }): boolean {
    if (
      !this.client.hasActiveHostSocket() ||
      !this.client.getState().lobby.inLobby ||
      !Number.isInteger(input.playerCount) ||
      input.playerCount < 2 ||
      input.playerCount > MAX_PLAYER_COUNT
    ) {
      return false;
    }
    const basePreset = getPresetConfig(input.presetId);
    const competitive = createCompetitiveConfig(basePreset, {
      playerCount: input.playerCount,
      mapLayoutId: input.mapLayoutId,
    });
    const currentRulesFlags = this.client.getConfig().rulesFlags;
    const nextConfig: SwarmSimConfig =
      currentRulesFlags !== competitive.rulesFlags
        ? Object.freeze({ ...competitive, rulesFlags: currentRulesFlags })
        : competitive;
    return this.client.sendLobbyConfig({
      seed: (input.seed >>> 0) || 1,
      config: nextConfig,
    });
  }

  public sendLobbyStart(): boolean {
    return this.client.sendLobbyStart();
  }

  public sendReturnToLobby(): boolean {
    return this.client.sendReturnToLobby();
  }

  public sendContinueSandbox(): boolean {
    if (!this.client.hasActivePlayerSocket()) {
      return false;
    }
    return this.client.sendCustomPlayerFrame(
      encodeClientContinueSandboxFrame(this.client.getBranchId()),
    );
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

  public sendHostReset(payload: ClientHostResetPayload): boolean {
    if (!this.client.hasActiveHostSocket()) {
      return false;
    }
    return this.client.sendCustomHostFrame(encodeClientHostResetFrame(payload));
  }

  /**
   * Throttled (`~6 Hz`, tile-change only) ephemeral hover cursor relay.
   * Gated on active player socket first so idle/disconnected clients send `0` packets.
   */
  public sendCursorHover(
    tileX: number,
    tileY: number,
    tool: PeerCursorTool,
    buildingId = 0,
  ): boolean {
    if (!this.client.hasActivePlayerSocket()) {
      return false;
    }
    const cfg = this.client.getConfig();
    return this.overlays.sendCursorHover(
      tileX,
      tileY,
      tool,
      buildingId,
      cfg.width,
      cfg.height,
    );
  }

  public uploadSnapshotNow(): Promise<boolean> {
    return this.client.uploadSnapshotNow();
  }

  public exportFullSwmrReplay(): Promise<ExportedRoomSwmrReplay> {
    return this.client.exportFullReplay(SWMR_REPLAY_CODEC);
  }

  public exportDesyncBugBundle(): Promise<ClientDiagnosticBugBundle> {
    return this.client.exportDesyncBugBundle();
  }
}
