import type { StateDigest } from '../../engine/sim/types.ts';
import {
  decodeTickCommands,
  encodeSwmrReplay,
  readSwarmConfigLE,
} from '../sim/codec.ts';
import { exportSwmrReplayFromState } from '../sim/replay.ts';
import {
  MATCH_STATUS_ACTIVE,
  PRESET_STANDARD,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  getPresetConfig,
} from '../sim/config.ts';
import type {
  MatchStatus,
  PlaceableBuildingId,
  SwarmCommand,
  SwarmSimConfig,
} from '../sim/config.ts';
import {
  NET_TUNING,
  buildClientWsProtocols,
  countMaskBits,
  decodeCatchupBundle,
  decodeServerWsFrame,
  encodeClientCommandsFrame,
  encodeClientContinueSandboxFrame,
  encodeClientCursorFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientHostResetFrame,
  encodeClientPauseFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientSnapshotUploadFrame,
  expandCatchupTickEntries,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  hexToBytes,
  isValidRoomId,
  parseJoinRoomResponse,
  parseRoomBugBundle,
  toUint8Array,
} from './protocol.ts';
import type {
  CatchupTickEntry,
  ClientHostResetPayload,
  DesyncSubsystemName,
  JoinRoomRequest,
  PeerCursorTool,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  ServerDesyncAlertPayload,
  ServerRewindProposalPayload,
} from './protocol.ts';
import {
  defaultOpenBrowserSocket,
  formatDisconnectReason,
  resolveDefaultOrigin,
  toWebSocketOrigin,
} from './browserSocket.ts';
import type {
  OpenRoomSocketFn,
  RoomFetchFn,
  RoomSocketConnection,
} from './browserSocket.ts';
import { TickJitterBuffer } from './jitterBuffer.ts';
import type {
  BlueprintToolMode,
  PendingBlueprint,
  PlacementFlashEvent,
  TeammateCursorState,
} from './overlayTypes.ts';
import { RoomOverlays } from './roomOverlays.ts';
import { TabTokenLease } from './tabTokenLease.ts';
import type { CreateTabChannelFn } from './tabTokenLease.ts';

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
} from './browserSocket.ts';
export type {
  CreateTabChannelFn,
  TabBroadcastChannel,
} from './tabTokenLease.ts';

export interface RoomSimTelemetryView {
  readonly sessionId: number;
  readonly tick: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly branchId: number;
  readonly paused: boolean;
  readonly clockMode: 'local' | 'remote';
}

export interface RoomSimExportView {
  readonly sessionId: number;
  readonly requestId: number;
  readonly tick: number;
  readonly branchId: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly hashes: StateDigest;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly SwarmCommand[];
}

/**
 * Structural subset of `WorkerHost` used by `RoomClient`, keeping `src/game/net/`
 * free of DOM/WebWorker global dependencies so both browser builds and `workerd`
 * multi-client Vitest suites run the exact same production `RoomClient`.
 */
export interface RoomSimHost {
  init(
    seed: number,
    config: SwarmSimConfig,
    options?: { readonly clockMode?: 'local' | 'remote'; readonly paused?: boolean },
  ): number;
  initFromSnapshot(
    seed: number,
    config: SwarmSimConfig,
    options: {
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly CatchupTickEntry[];
      readonly clockMode?: 'local' | 'remote';
      readonly paused?: boolean;
      readonly transferSnapshot?: boolean;
    },
  ): number;
  setPaused(paused: boolean): void;
  pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly SwarmCommand[],
  ): void;
  pushRemoteCatchup(branchId: number, ticks: readonly CatchupTickEntry[]): void;
  pushRemoteBranch(branchId: number, targetTick: number, pause?: boolean): void;
  exportState(options?: { readonly includeCommands?: boolean }): Promise<RoomSimExportView>;
  getTelemetry(): RoomSimTelemetryView | null;
}

export type RoomConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export interface RoomClientState {
  readonly phase: RoomConnectionPhase;
  readonly roomId: string | null;
  readonly slot: number;
  readonly role: RoomRole | null;
  readonly playerUid: string | null;
  readonly connectedPlayerCount: number;
  readonly connectedMask: number;
  readonly uploaderSlot: number;
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly branchId: number;
  readonly serverTick: number;
  readonly appliedTick: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: MatchStatus;
  readonly spectatorCount: number;
  readonly players: readonly RoomPlayerProfile[];
  readonly usedSnapshotFallback: boolean;
  readonly hydratedSnapshotTick: number | null;
  readonly latestSafeSpots: readonly RoomSafeSpotRecord[];
  readonly rewindProposal: ServerRewindProposalPayload | null;
  readonly desyncAlert: ServerDesyncAlertPayload | null;
  readonly lastError: string | null;
}

export interface ClientDiagnosticBugBundle {
  readonly exportedAtIso: string;
  readonly clientSlot: number;
  readonly clientTick: number;
  readonly clientBranchId: number;
  readonly clientHashes: StateDigest | null;
  readonly desyncSubsystem: DesyncSubsystemName | null;
  readonly serverBundle: RoomBugBundle;
}

export interface ExportedRoomSwmrReplay {
  readonly bytes: Uint8Array;
  readonly seed: number;
  readonly tick: number;
  readonly branchId: number;
  readonly usedCatchupHistory: boolean;
}

export interface RoomClientOptions {
  readonly baseOrigin?: string;
  readonly fetchFn?: RoomFetchFn;
  readonly openSocketFn?: OpenRoomSocketFn;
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
  readonly onError?: (message: string) => void;
}

interface PendingHydrationGate {
  readonly expectedSessionId: number;
  settled: boolean;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface VerifiedHashSample {
  readonly branchId: number;
  readonly tick: number;
  readonly hashes: StateDigest;
}

function deduplicateSafeSpots(
  spots: readonly RoomSafeSpotRecord[],
): RoomSafeSpotRecord[] {
  const seen = new Set<number>();
  const out: RoomSafeSpotRecord[] = [];
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i];
    if (spot === undefined || seen.has(spot.id)) continue;
    seen.add(spot.id);
    out.push(spot);
    if (out.length >= NET_TUNING.maxSafeSpots) break;
  }
  return out;
}

/**
 * Client-side multiplayer room coordinator binding `RoomDO` WebSockets & catch-up HTTP
 * routes to `WorkerHost` (`initFromSnapshot`, `pushRemoteTick`, `pushRemoteCatchup`,
 * `pushRemoteBranch`, and `exportState`), a 2-tick playback jitter buffer, and
 * render-only pending blueprint ghosts.
 */
export class RoomClient {
  private readonly host: RoomSimHost;
  private readonly baseOrigin: string;
  private readonly fetchFn: RoomFetchFn;
  private readonly openSocketFn: OpenRoomSocketFn;
  private readonly heartbeatIntervalTicks: number;
  private readonly snapshotUploadIntervalTicks: number;
  private readonly autoUploadSnapshots: boolean;
  private readonly readStoredToken: ((roomId: string) => string | null) | undefined;
  private readonly writeStoredToken:
    | ((roomId: string, token: string) => void)
    | undefined;
  private readonly onStateChange: ((state: RoomClientState) => void) | undefined;
  private readonly onSessionConfig:
    | ((seed: number, config: SwarmSimConfig) => void)
    | undefined;
  private readonly onError: ((message: string) => void) | undefined;

  private readonly tabTokenLease: TabTokenLease;
  private readonly jitterBuffer: TickJitterBuffer;
  private readonly overlays: RoomOverlays;

  private phase: RoomConnectionPhase = 'disconnected';
  private roomId: string | null = null;
  private sessionToken: string | null = null;
  private slot = 0;
  private role: RoomRole | null = null;
  private playerUid: string | null = null;
  private connectedMask = 0;
  private uploaderSlot = 0;
  private seed = 1337;
  private config: SwarmSimConfig = getPresetConfig(PRESET_STANDARD);
  private branchId = 0;
  private serverTick = 0;
  private appliedTick = 0;
  private paused = false;
  private pausedBySlot = 0;
  private matchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private spectatorCount = 0;
  private players: RoomPlayerProfile[] = [];
  private usedSnapshotFallback = false;
  private hydratedSnapshotTick: number | null = null;
  private latestSafeSpots: RoomSafeSpotRecord[] = [];
  private rewindProposal: ServerRewindProposalPayload | null = null;
  private desyncAlert: ServerDesyncAlertPayload | null = null;
  private lastError: string | null = null;

  private socket: RoomSocketConnection | null = null;
  private hydrating = false;
  private hydrationGate: PendingHydrationGate | null = null;
  private preHydrationFrames: Uint8Array[] = [];

  private lastHeartbeatTick = -1;
  private lastReportedMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private lastUploadedSnapshotTick = -1;
  private uploadInFlight = false;
  private latestHashes: VerifiedHashSample | null = null;
  private connectionEpoch = 0;
  private disposed = false;

  public constructor(host: RoomSimHost, options: RoomClientOptions = {}) {
    this.host = host;
    this.baseOrigin = options.baseOrigin ?? resolveDefaultOrigin();
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.openSocketFn = options.openSocketFn ?? defaultOpenBrowserSocket;
    this.heartbeatIntervalTicks = Math.max(
      1,
      options.heartbeatIntervalTicks ?? NET_TUNING.heartbeatIntervalTicks,
    );
    this.snapshotUploadIntervalTicks = Math.max(
      1,
      options.snapshotUploadIntervalTicks ?? NET_TUNING.snapshotUploadIntervalTicks,
    );
    this.autoUploadSnapshots = options.autoUploadSnapshots ?? true;
    this.readStoredToken = options.readStoredToken;
    this.writeStoredToken = options.writeStoredToken;
    this.onStateChange = options.onStateChange;
    this.onSessionConfig = options.onSessionConfig;
    this.onError = options.onError;

    this.tabTokenLease = new TabTokenLease({
      createTabChannel: options.createTabChannel,
      tabProbeTimeoutMs: options.tabProbeTimeoutMs,
    });
    this.overlays = new RoomOverlays({
      cursorThrottleMs: options.cursorThrottleMs,
      resolvePlayerName: (slot) => this.resolvePlayerName(slot),
      dispatchCursorFrame: (payload) => {
        const socket = this.getActivePlayerSocket();
        if (socket === null) {
          return false;
        }
        socket.send(encodeClientCursorFrame(payload));
        return true;
      },
      onPendingBlueprintsChange: options.onPendingBlueprintsChange,
      onTeammateCursorsChange: options.onTeammateCursorsChange,
      onPlacementFlashes: options.onPlacementFlashes,
    });
    this.jitterBuffer = new TickJitterBuffer(
      options.jitterBufferTicks ?? NET_TUNING.jitterBufferTicks,
      {
        isDisposed: () => this.disposed,
        onDrainSingle: (entry) => {
          this.overlays.handleDrainedTickCommands(entry.commands);
          this.host.pushRemoteTick(this.branchId, entry.tick, entry.commands);
        },
        onDrainBatch: (batch) => {
          for (let i = 0; i < batch.length; i++) {
            const entry = batch[i];
            if (entry !== undefined) {
              this.overlays.handleDrainedTickCommands(entry.commands);
            }
          }
          this.host.pushRemoteCatchup(this.branchId, batch);
        },
      },
      options.tickHz !== undefined ? { tickHz: options.tickHz } : {},
    );
  }

  public isConnected(): boolean {
    return this.phase === 'connected' && this.socket !== null;
  }

  public isActiveOrConnecting(): boolean {
    return this.phase === 'connecting' || this.phase === 'connected';
  }

  public getSessionToken(): string | null {
    return this.sessionToken;
  }

  public getPendingBlueprints(): readonly PendingBlueprint[] {
    return this.overlays.getPendingBlueprints();
  }

  public getTeammateCursors(): readonly TeammateCursorState[] {
    return this.overlays.getTeammateCursors();
  }

  public resolvePlayerName(slot: number): string {
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p !== undefined && p.slot === slot) {
        return p.displayName;
      }
    }
    return formatDefaultPlayerName(slot);
  }

  public getState(): RoomClientState {
    return {
      phase: this.phase,
      roomId: this.roomId,
      slot: this.slot,
      role: this.role,
      playerUid: this.playerUid,
      connectedPlayerCount: countMaskBits(this.connectedMask),
      connectedMask: this.connectedMask,
      uploaderSlot: this.uploaderSlot,
      seed: this.seed,
      config: this.config,
      branchId: this.branchId,
      serverTick: this.serverTick,
      appliedTick: this.appliedTick,
      paused: this.paused,
      pausedBySlot: this.pausedBySlot,
      matchStatus: this.matchStatus,
      spectatorCount: this.spectatorCount,
      players: this.players,
      usedSnapshotFallback: this.usedSnapshotFallback,
      hydratedSnapshotTick: this.hydratedSnapshotTick,
      latestSafeSpots: this.latestSafeSpots,
      rewindProposal: this.rewindProposal,
      desyncAlert: this.desyncAlert,
      lastError: this.lastError,
    };
  }

  public async connect(
    rawRoomId: string,
    joinOptions: JoinRoomRequest = {},
  ): Promise<RoomClientState> {
    if (this.disposed) {
      throw new Error('RoomClient has already been disposed');
    }
    const roomId = rawRoomId.trim();
    if (!isValidRoomId(roomId)) {
      throw new Error(
        `Invalid room code "${roomId}" (use 3..32 letters, numbers, "-" or "_")`,
      );
    }

    this.disconnectInternal(false);
    const epoch = ++this.connectionEpoch;
    let connectInFlight = true;
    let closedDuringConnectError: string | null = null;

    this.phase = 'connecting';
    this.roomId = roomId;
    this.lastError = null;
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.emitState();

    try {
      const wantsSpectator = joinOptions.spectator === true;
      let storedToken: string | undefined;
      if (joinOptions.sessionToken !== undefined) {
        storedToken = joinOptions.sessionToken;
        if (!wantsSpectator) {
          this.tabTokenLease.claim(roomId, storedToken, true);
        }
      } else if (!wantsSpectator) {
        const candidateToken = this.readStoredToken?.(roomId) ?? null;
        if (candidateToken !== null && candidateToken.length > 0) {
          const claimedElsewhere = await this.tabTokenLease.probe(
            roomId,
            candidateToken,
            () => epoch !== this.connectionEpoch || this.disposed,
          );
          if (epoch !== this.connectionEpoch || this.disposed) {
            return this.getState();
          }
          if (!claimedElsewhere) {
            storedToken = candidateToken;
            this.tabTokenLease.claim(roomId, storedToken, true);
          } else {
            this.tabTokenLease.clearClaim();
          }
        }
      }

      const joinPayload: JoinRoomRequest = {
        ...joinOptions,
        ...(storedToken !== undefined ? { sessionToken: storedToken } : {}),
      };

      const joinRes = await this.fetchFn(
        `${this.baseOrigin}/api/rooms/${encodeURIComponent(roomId)}/join`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(joinPayload),
        },
      );
      if (!joinRes.ok) {
        const errText = await joinRes.text();
        throw new Error(`Failed to join room "${roomId}" (${joinRes.status}): ${errText}`);
      }
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }

      const joined = parseJoinRoomResponse(await joinRes.json());
      const decodedConfig = readSwarmConfigLE(hexToBytes(joined.configHex));

      this.sessionToken = joined.sessionToken;
      if (joined.role !== 'spectator') {
        this.tabTokenLease.claim(roomId, joined.sessionToken, true);
      }
      this.slot = joined.slot;
      this.role = joined.role;
      this.playerUid = joined.playerUid;
      this.seed = joined.seed;
      this.config = decodedConfig;
      this.branchId = joined.branchId;
      this.serverTick = joined.currentTick;
      this.paused = joined.paused;
      this.matchStatus = joined.matchStatus;
      if (joined.role !== 'spectator') {
        this.writeStoredToken?.(roomId, joined.sessionToken);
      }

      this.hydrating = true;
      this.preHydrationFrames = [];

      // Open authenticated WebSocket before or alongside catch-up so zero live ticks slip past
      const wsOrigin = toWebSocketOrigin(this.baseOrigin);
      const wsUrl = `${wsOrigin}/api/rooms/${encodeURIComponent(roomId)}/ws`;
      const protocols = buildClientWsProtocols(joined.sessionToken);

      const socket = await this.openSocketFn(wsUrl, protocols, {
        onOpen: () => {
          // Wait until hydration completes before transitioning phase -> connected
        },
        onMessage: (data) => {
          if (epoch !== this.connectionEpoch) return;
          this.handleRawSocketMessage(data);
        },
        onClose: (code, reason) => {
          if (epoch !== this.connectionEpoch) return;
          const message = formatDisconnectReason(this.roomId, code, reason);
          if (connectInFlight) {
            closedDuringConnectError = message;
            this.socket = null;
            if (this.hydrationGate !== null && !this.hydrationGate.settled) {
              this.hydrationGate.settled = true;
              const gate = this.hydrationGate;
              this.hydrationGate = null;
              gate.reject(new Error(message));
            }
            // Let connect()'s catch handler emit the single error transition
            return;
          }
          if (this.phase !== 'disconnected') {
            this.connectionEpoch++;
            this.clearActiveSessionState({ gateRejectMessage: message });
            this.phase = 'error';
            this.lastError = message;
            this.emitState();
            this.onError?.(message);
          }
        },
        onError: (msg) => {
          if (epoch !== this.connectionEpoch) return;
          this.reportError(msg);
        },
      });

      if (epoch !== this.connectionEpoch) {
        socket.close(1000, 'Superseded');
        return this.getState();
      }
      this.socket = socket;

      // Download catch-up bundle (nearest Snapshot + delta tick_commands) and hydrate WorkerHost
      const catchupBundle = await this.fetchCatchupBundle(roomId, false);
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }
      if (closedDuringConnectError !== null) {
        throw new Error(closedDuringConnectError);
      }

      await this.hydrateWorkerFromBundle(roomId, catchupBundle, epoch);
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }
      if (closedDuringConnectError !== null) {
        throw new Error(closedDuringConnectError);
      }

      connectInFlight = false;
      this.hydrating = false;
      this.phase = 'connected';

      // Replay any WebSocket frames that arrived while Snapshot hydration was in progress
      const buffered = this.preHydrationFrames;
      this.preHydrationFrames = [];
      for (let i = 0; i < buffered.length; i++) {
        const raw = buffered[i];
        if (raw !== undefined) {
          this.processDecodedServerFrame(raw);
        }
      }

      this.emitState();
      return this.getState();
    } catch (err: unknown) {
      connectInFlight = false;
      if (epoch === this.connectionEpoch) {
        this.connectionEpoch++;
        const message = err instanceof Error ? err.message : String(err);
        this.clearActiveSessionState({ closeSocketReason: 'Connect failed' });
        this.latestSafeSpots = [];
        this.phase = 'error';
        this.lastError = message;
        this.emitState();
        this.onError?.(message);
      }
      throw err;
    }
  }

  public disconnect(): void {
    this.disconnectInternal(true);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disconnectInternal(false);
    this.tabTokenLease.dispose();
  }

  /**
   * Forwarded by main thread whenever `WorkerHost.onFrame` delivers a simulation frame.
   * Settles snapshot hydration gates, drives periodic hash heartbeats, prunes expired
   * pending blueprint ghosts, and triggers designated peer Snapshot uploads.
   */
  public notifySimFrame(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: MatchStatus,
  ): void {
    if (this.disposed) return;

    if (
      this.hydrationGate !== null &&
      !this.hydrationGate.settled &&
      sessionId === this.hydrationGate.expectedSessionId
    ) {
      this.hydrationGate.settled = true;
      const gate = this.hydrationGate;
      this.hydrationGate = null;
      gate.resolve();
    }

    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    const verifiedBranchId = branchId >>> 0;
    if (verifiedBranchId !== this.branchId) {
      return;
    }

    const verifiedTick = tick >>> 0;
    this.appliedTick = verifiedTick;
    this.latestHashes = {
      branchId: verifiedBranchId,
      tick: verifiedTick,
      hashes,
    };
    this.matchStatus = matchStatus;
    this.overlays.pruneExpiredBlueprints(this.appliedTick);

    if (this.socket === null || this.slot < 1 || this.role === 'spectator') {
      return;
    }

    const statusTransitioned =
      matchStatus !== this.lastReportedMatchStatus &&
      matchStatus !== MATCH_STATUS_ACTIVE;
    const dueForPeriodicHeartbeat =
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastHeartbeatTick &&
      (this.appliedTick % this.heartbeatIntervalTicks === 0 ||
        this.appliedTick % this.snapshotUploadIntervalTicks === 0);

    if (statusTransitioned || dueForPeriodicHeartbeat) {
      this.lastHeartbeatTick = this.appliedTick;
      this.lastReportedMatchStatus = matchStatus;
      this.socket.send(
        encodeClientHeartbeatFrame({
          branchId: this.branchId,
          tick: this.appliedTick,
          matchStatus,
          hashes,
        }),
      );
    } else if (matchStatus === MATCH_STATUS_ACTIVE) {
      this.lastReportedMatchStatus = MATCH_STATUS_ACTIVE;
    }

    if (
      this.autoUploadSnapshots &&
      this.slot === this.uploaderSlot &&
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastUploadedSnapshotTick &&
      this.appliedTick % this.snapshotUploadIntervalTicks === 0 &&
      !this.uploadInFlight
    ) {
      void this.uploadSnapshotNow();
    }
  }

  /**
   * Forwarded by main thread whenever `WorkerHost.onError` fires.
   * Rejects an active `initFromSnapshot` hydration gate so `RoomClient` can
   * automatically fall back to trustless tick-0 `tick_commands` replay.
   */
  public notifySimError(message: string): boolean {
    if (this.hydrationGate !== null && !this.hydrationGate.settled) {
      this.hydrationGate.settled = true;
      const gate = this.hydrationGate;
      this.hydrationGate = null;
      gate.reject(new Error(message));
      return true;
    }
    return false;
  }

  public sendTileAction(
    tool: BlueprintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ): boolean {
    if (this.getActivePlayerSocket() === null) {
      return false;
    }

    const cmd =
      tool === 'place'
        ? createPlaceBuildingCmd(0, 0, this.slot, tileX, tileY, buildingId)
        : createRemoveBuildingCmd(0, 0, this.slot, tileX, tileY);

    this.overlays.recordLocalTileAction(
      tool,
      tileX,
      tileY,
      buildingId,
      this.slot,
      this.paused,
      this.appliedTick,
    );

    this.sendCommands([cmd]);
    return true;
  }

  public sendCommands(commands: readonly SwarmCommand[]): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || commands.length === 0) {
      return false;
    }

    const normalized = commands.map((cmd, idx) => ({
      ...cmd,
      tick: 0,
      seq: idx >>> 0,
      playerId: this.slot,
    }));
    const bytes = encodeClientCommandsFrame(
      {
        branchId: this.branchId,
        tick: 0,
        commands: normalized,
      },
      this.config,
    );
    socket.send(bytes);
    return true;
  }

  public sendPause(paused: boolean): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null) {
      return false;
    }
    socket.send(encodeClientPauseFrame(this.branchId, paused));
    return true;
  }

  public sendContinueSandbox(): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null) {
      return false;
    }
    socket.send(encodeClientContinueSandboxFrame(this.branchId));
    return true;
  }

  public requestRewind(
    targetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null) {
      return false;
    }
    const clamped = Math.max(0, Math.min(this.serverTick, Math.trunc(targetTick)));
    socket.send(
      encodeClientRewindVoteFrame(this.branchId, clamped, pause, reason),
    );
    return true;
  }

  public approvePendingRewind(): boolean {
    if (this.rewindProposal === null || this.getActivePlayerSocket() === null) {
      return false;
    }
    return this.requestRewind(
      this.rewindProposal.targetTick,
      this.rewindProposal.pause,
      this.rewindProposal.reason,
    );
  }

  public cancelOrDeclineRewind(): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || this.rewindProposal === null) {
      return false;
    }
    socket.send(encodeClientRewindCancelFrame(this.branchId));
    return true;
  }

  public dismissSafeSpot(safeSpotId: number): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null) {
      return false;
    }
    const cleanId = safeSpotId >>> 0;
    const next = this.latestSafeSpots.filter((spot) => spot.id !== cleanId);
    if (next.length !== this.latestSafeSpots.length) {
      this.latestSafeSpots = next;
      this.emitState();
    }
    socket.send(encodeClientDismissSafeSpotFrame(this.branchId, cleanId));
    return true;
  }

  public sendHostReset(payload: ClientHostResetPayload): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot !== 1 ||
      this.role !== 'host'
    ) {
      return false;
    }
    this.socket.send(encodeClientHostResetFrame(payload));
    return true;
  }

  /**
   * Throttled (`~6 Hz`, tile-change only) ephemeral hover cursor relay.
   * Sends `0` packets when idle or within the same tile so Cloudflare DO Hibernation stays clean.
   */
  public sendCursorHover(
    tileX: number,
    tileY: number,
    tool: PeerCursorTool,
    buildingId = 0,
  ): boolean {
    if (this.getActivePlayerSocket() === null) {
      return false;
    }
    return this.overlays.sendCursorHover(
      tileX,
      tileY,
      tool,
      buildingId,
      this.config.width,
      this.config.height,
    );
  }

  /**
   * Export live Snapshot bytes from `WorkerHost.exportState()` and upload
   * to `RoomDO` for `inspectSnapshotHeader` validation and SQLite persistence.
   */
  public async uploadSnapshotNow(): Promise<boolean> {
    if (this.getActivePlayerSocket() === null || this.uploadInFlight) {
      return false;
    }

    this.uploadInFlight = true;
    try {
      const exported = await this.host.exportState();
      const socket = this.getActivePlayerSocket();
      if (socket === null || (exported.branchId >>> 0) !== this.branchId) {
        return false;
      }

      // Send matching heartbeat right before snapshot upload so RoomDO always has local hash truth
      socket.send(
        encodeClientHeartbeatFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          matchStatus: this.matchStatus,
          hashes: exported.hashes,
        }),
      );

      socket.send(
        encodeClientSnapshotUploadFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          rootHash: exported.hashes.root,
          stateBlob: exported.snapshot,
        }),
      );
      this.lastUploadedSnapshotTick = exported.tick;
      return true;
    } finally {
      this.uploadInFlight = false;
    }
  }

  /**
   * Assemble a full tick-0 verifiable `.swmr` replay for any co-op peer — including
   * late joiners hydrated from a mid-match Snapshot (`minReplayableTick > 0`) — by
   * fetching sparse `1..T` `tick_commands` via `/catchup?ignoreSnapshots=1`, filtering
   * strictly to `1..exported.tick`, and pairing with verified local Worker `hashes.root`.
   */
  public async exportFullSwmrReplay(): Promise<ExportedRoomSwmrReplay> {
    const activeRoomId = this.roomId;
    if (activeRoomId === null) {
      throw new Error('Not connected to a room');
    }

    const exported = await this.host.exportState({ includeCommands: true });
    const finalTick = exported.tick >>> 0;
    const exportedBranch = exported.branchId >>> 0;

    if (exported.minReplayableTick === 0) {
      return {
        bytes: exportSwmrReplayFromState(exported),
        seed: this.seed >>> 0,
        tick: finalTick,
        branchId: exportedBranch,
        usedCatchupHistory: false,
      };
    }

    const bundle = await this.fetchCatchupBundle(activeRoomId, true);
    const bundleBranch = bundle.branchId >>> 0;
    if (bundleBranch !== exportedBranch) {
      throw new Error(
        `Room branched during replay export (local branch #${exportedBranch} vs server branch #${bundleBranch}); retry export.`,
      );
    }
    if ((bundle.currentTick >>> 0) < finalTick) {
      throw new Error(
        `Server command history (tick ${bundle.currentTick}) is behind local replay tick (${finalTick}); retry export.`,
      );
    }

    const commands: SwarmCommand[] = [];
    for (let i = 0; i < bundle.tickCommands.length; i++) {
      const row = bundle.tickCommands[i];
      if (row === undefined) continue;
      const tick = row.tick >>> 0;
      if (tick < 1 || tick > finalTick) {
        continue;
      }
      const tickCmds = decodeTickCommands(row.commandsBlob, tick, bundle.config);
      for (let j = 0; j < tickCmds.length; j++) {
        const cmd = tickCmds[j];
        if (cmd !== undefined) {
          commands.push(cmd);
        }
      }
    }

    const bytes = encodeSwmrReplay({
      simVersion: bundle.simVersion,
      seed: bundle.seed,
      config: bundle.config,
      branchId: exportedBranch,
      finalTick,
      claimedRootHash: exported.hashes.root,
      commands,
    });

    return {
      bytes,
      seed: bundle.seed >>> 0,
      tick: finalTick,
      branchId: exportedBranch,
      usedCatchupHistory: true,
    };
  }

  /**
   * Build a complete desync/repro diagnostic bundle combining `RoomDO`'s `0..T`
   * canonical command stream & diverging peer `StateDigest` with local `WorkerHost.exportState()`.
   */
  public async exportDesyncBugBundle(): Promise<ClientDiagnosticBugBundle> {
    if (this.roomId === null) {
      throw new Error('Not connected to a room');
    }
    const res = await this.fetchFn(
      `${this.baseOrigin}/api/rooms/${encodeURIComponent(this.roomId)}/bug-bundle`,
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch room bug bundle (${res.status})`);
    }
    const serverBundle = parseRoomBugBundle(await res.json());

    const sample = this.latestHashes;
    let localHashes =
      sample !== null && sample.branchId === this.branchId ? sample.hashes : null;
    let localTick =
      sample !== null && sample.branchId === this.branchId
        ? sample.tick
        : this.appliedTick;
    let localBranch = this.branchId;
    try {
      const exported = await this.host.exportState();
      localHashes = exported.hashes;
      localTick = exported.tick;
      localBranch = exported.branchId;
    } catch {
      // Fall back to latest observed frame telemetry if Worker is mid-reset
    }

    return {
      exportedAtIso: new Date().toISOString(),
      clientSlot: this.slot,
      clientTick: localTick,
      clientBranchId: localBranch,
      clientHashes: localHashes,
      desyncSubsystem:
        this.desyncAlert?.subsystem ?? serverBundle.desync?.subsystem ?? null,
      serverBundle,
    };
  }

  // --- Internal Hydration, Guards & Frame Handlers ---

  private getActivePlayerSocket(): RoomSocketConnection | null {
    if (
      this.disposed ||
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return null;
    }
    return this.socket;
  }

  private async fetchCatchupBundle(
    roomId: string,
    ignoreSnapshots: boolean,
    fromTick?: number,
  ): Promise<RoomCatchupBundle> {
    const url = new URL(
      `${this.baseOrigin}/api/rooms/${encodeURIComponent(roomId)}/catchup`,
    );
    if (ignoreSnapshots) {
      url.searchParams.set('ignoreSnapshots', '1');
    }
    if (fromTick !== undefined) {
      url.searchParams.set('fromTick', String(fromTick));
    }
    const res = await this.fetchFn(url.toString());
    if (!res.ok) {
      throw new Error(`Failed to fetch catch-up bundle (${res.status})`);
    }
    const buf = await res.arrayBuffer();
    return decodeCatchupBundle(new Uint8Array(buf));
  }

  private async hydrateWorkerFromBundle(
    roomId: string,
    bundle: RoomCatchupBundle,
    epoch: number,
  ): Promise<void> {
    this.seed = bundle.seed;
    this.config = bundle.config;
    this.branchId = bundle.branchId;
    this.serverTick = bundle.currentTick;
    this.paused = bundle.paused;
    this.pausedBySlot = bundle.paused ? (bundle.pausedBySlot ?? 0) : 0;
    this.matchStatus = bundle.matchStatus;
    this.latestSafeSpots = deduplicateSafeSpots(bundle.safeSpots);
    if (bundle.players !== undefined && bundle.players.length > 0) {
      this.players = [...bundle.players];
    }
    if (bundle.spectatorCount !== undefined) {
      this.spectatorCount = bundle.spectatorCount;
    }
    if (bundle.rewindProposal !== undefined) {
      this.rewindProposal =
        bundle.rewindProposal === null
          ? null
          : {
              proposerSlot: bundle.rewindProposal.proposerSlot,
              votesRequired: bundle.rewindProposal.votesRequired,
              votedMask: bundle.rewindProposal.votedMask,
              ...(bundle.rewindProposal.declinedMask !== 0
                ? { declinedMask: bundle.rewindProposal.declinedMask }
                : {}),
              ...(bundle.rewindProposal.pause !== undefined
                ? { pause: bundle.rewindProposal.pause }
                : {}),
              ...(bundle.rewindProposal.reason !== undefined
                ? { reason: bundle.rewindProposal.reason }
                : {}),
              branchId: bundle.rewindProposal.branchId,
              targetTick: bundle.rewindProposal.targetTick,
            };
    }
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = bundle.matchStatus;
    this.latestHashes = null;
    this.jitterBuffer.clear();
    this.overlays.clearPendingBlueprints();
    this.overlays.clearTeammateCursors();

    this.onSessionConfig?.(bundle.seed, bundle.config);

    if (bundle.snapshot !== null) {
      const snap = bundle.snapshot;
      const catchupTicks = expandCatchupTickEntries(bundle, snap.tick);
      try {
        await this.runGatedHydration(() =>
          this.host.initFromSnapshot(bundle.seed, bundle.config, {
            snapshotTick: snap.tick,
            snapshot: snap.stateBlob,
            expectedRootHash: snap.rootHash,
            branchId: bundle.branchId,
            catchupTicks,
            clockMode: 'remote',
            paused: bundle.paused,
          }),
        );
        this.hydratedSnapshotTick = snap.tick;
        this.appliedTick = bundle.currentTick;
        if (bundle.paused && (bundle.pendingCommands?.length ?? 0) > 0) {
          this.overlays.applyAuthoritativePausedCommands(
            bundle.pendingCommands ?? [],
            this.appliedTick,
          );
        }
        return;
      } catch (snapErr: unknown) {
        // Peer snapshot failed expectedRootHash or deserialize validation ->
        // automatically fall back to trustless tick-0 command stream replay!
        if (epoch !== this.connectionEpoch) return;
        if (this.socket === null) {
          throw snapErr;
        }
        this.usedSnapshotFallback = true;
        const fallbackBundle = await this.fetchCatchupBundle(roomId, true);
        if (epoch !== this.connectionEpoch || this.socket === null) return;
        await this.hydrateFromTickZero(fallbackBundle);
        if (
          fallbackBundle.paused &&
          (fallbackBundle.pendingCommands?.length ?? 0) > 0
        ) {
          this.overlays.applyAuthoritativePausedCommands(
            fallbackBundle.pendingCommands ?? [],
            this.appliedTick,
          );
        }
        return;
      }
    }

    await this.hydrateFromTickZero(bundle);
    if (bundle.paused && (bundle.pendingCommands?.length ?? 0) > 0) {
      this.overlays.applyAuthoritativePausedCommands(
        bundle.pendingCommands ?? [],
        this.appliedTick,
      );
    }
  }

  private async hydrateFromTickZero(bundle: RoomCatchupBundle): Promise<void> {
    this.latestHashes = null;
    await this.runGatedHydration(() =>
      this.host.init(bundle.seed, bundle.config, {
        clockMode: 'remote',
        paused: bundle.paused,
      }),
    );
    if (bundle.branchId > 0) {
      this.latestHashes = null;
      this.host.pushRemoteBranch(bundle.branchId, 0, bundle.paused);
    }
    if (bundle.currentTick > 0) {
      this.latestHashes = null;
      const entries = expandCatchupTickEntries(bundle, 0);
      this.host.pushRemoteCatchup(bundle.branchId, entries);
    }
    this.hydratedSnapshotTick = null;
    this.appliedTick = bundle.currentTick;
  }

  private runGatedHydration(startSessionFn: () => number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const outcome: {
        state: 'pending' | 'resolved' | 'rejected';
        error: Error | null;
      } = {
        state: 'pending',
        error: null,
      };
      let gateRef: PendingHydrationGate | null = null;

      const prevSession = this.host.getTelemetry()?.sessionId ?? 0;
      const predictedSession = ((prevSession + 1) >>> 0) || 1;
      const activeGate: PendingHydrationGate = {
        expectedSessionId: predictedSession,
        settled: false,
        resolve: () => {
          if (gateRef !== null) {
            resolve();
          } else {
            outcome.state = 'resolved';
          }
        },
        reject: (err) => {
          if (gateRef !== null) {
            reject(err);
          } else {
            outcome.state = 'rejected';
            outcome.error = err;
          }
        },
      };
      this.hydrationGate = activeGate;

      let actualSessionId: number;
      try {
        actualSessionId = startSessionFn();
      } catch (err: unknown) {
        this.hydrationGate = null;
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (activeGate.settled) {
        this.hydrationGate = null;
        if (outcome.state === 'resolved') {
          resolve();
        } else if (outcome.error !== null) {
          reject(outcome.error);
        }
        return;
      }

      gateRef = {
        expectedSessionId: actualSessionId,
        settled: false,
        resolve,
        reject,
      };
      this.hydrationGate = gateRef;
    });
  }

  private handleRawSocketMessage(data: ArrayBuffer | Uint8Array | string): void {
    if (typeof data === 'string') {
      return;
    }
    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    const bytes = toUint8Array(data);
    if (this.hydrating) {
      this.preHydrationFrames.push(bytes);
      return;
    }
    this.processDecodedServerFrame(bytes);
  }

  private processDecodedServerFrame(bytes: Uint8Array): void {
    let frame;
    try {
      frame = decodeServerWsFrame(bytes, this.config);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reportError(`Invalid server frame: ${msg}`);
      return;
    }

    switch (frame.type) {
      case 'welcome': {
        this.slot = frame.slot;
        this.role = frame.role;
        this.connectedMask = frame.connectedMask;
        this.uploaderSlot = frame.uploaderSlot;
        const isStaleTimeline =
          frame.branchId < this.branchId ||
          (frame.branchId === this.branchId && frame.currentTick < this.serverTick);
        if (!isStaleTimeline) {
          this.branchId = frame.branchId;
          this.paused = frame.paused;
          this.pausedBySlot = frame.paused ? (frame.pausedBySlot ?? 0) : 0;
          this.matchStatus = frame.matchStatus;
          if (frame.currentTick > this.serverTick) {
            this.serverTick = frame.currentTick;
          }
          this.host.setPaused(frame.paused);
        }
        this.emitState();
        return;
      }

      case 'tick': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        if (frame.tick > this.serverTick) {
          this.serverTick = frame.tick;
        }
        this.jitterBuffer.enqueue(
          frame.tick,
          frame.commands,
          this.appliedTick,
          this.paused,
        );
        return;
      }

      case 'pauseState': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.paused = frame.paused;
        this.pausedBySlot = frame.paused ? frame.actorSlot : 0;
        this.matchStatus = frame.matchStatus;
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
        if (frame.paused) {
          // Drain buffered ticks immediately so all paused peers settle on exact currentTick
          this.jitterBuffer.flushAll();
        } else {
          // Transition shared paused blueprints into tick-expiring jitter ghosts so they never flicker on unpause
          this.overlays.promotePausedBlueprintsForLiveDrain(this.appliedTick);
        }
        this.host.setPaused(frame.paused);
        this.emitState();
        return;
      }

      case 'rewindProposal': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.rewindProposal = frame.cancelled === true ? null : frame;
        this.emitState();
        return;
      }

      case 'remoteBranch': {
        if (frame.branchId <= this.branchId) {
          return;
        }
        this.applyAuthoritativeRemoteBranch(
          frame.branchId,
          frame.targetTick,
          frame.paused,
          frame.actorSlot,
        );
        return;
      }

      case 'peerRoster': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.connectedMask = frame.connectedMask;
        this.uploaderSlot = frame.uploaderSlot;
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
        this.emitState();
        return;
      }

      case 'safeSpot': {
        if (
          frame.branchId !== this.branchId ||
          this.latestSafeSpots.some((existing) => existing.id === frame.safeSpotId)
        ) {
          return;
        }
        const spot: RoomSafeSpotRecord = {
          id: frame.safeSpotId,
          branchId: frame.branchId,
          tick: frame.tick,
          reason: formatDisconnectSafeSpotReason(frame.disconnectedSlot),
          createdAt: Date.now(),
        };
        this.latestSafeSpots = [spot, ...this.latestSafeSpots].slice(
          0,
          NET_TUNING.maxSafeSpots,
        );
        this.emitState();
        return;
      }

      case 'desyncAlert': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.desyncAlert = frame;
        this.paused = true;
        this.pausedBySlot = 0;
        this.jitterBuffer.flushAll();
        this.host.setPaused(true);
        const msg = `Desync detected at tick ${frame.tick} (${frame.subsystem}: slot #${frame.slotA} vs #${frame.slotB})`;
        this.reportError(msg);
        return;
      }

      case 'error': {
        this.reportError(frame.message);
        return;
      }

      case 'hashCheck': {
        const socket = this.getActivePlayerSocket();
        const sample = this.latestHashes;
        if (
          socket === null ||
          frame.branchId !== this.branchId ||
          sample === null ||
          sample.branchId !== frame.branchId ||
          sample.tick !== frame.tick ||
          this.appliedTick !== frame.tick
        ) {
          return;
        }
        this.lastHeartbeatTick = sample.tick;
        this.lastReportedMatchStatus = this.matchStatus;
        socket.send(
          encodeClientHeartbeatFrame({
            branchId: sample.branchId,
            tick: sample.tick,
            matchStatus: this.matchStatus,
            hashes: sample.hashes,
          }),
        );
        return;
      }

      case 'playerDirectory': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.spectatorCount = frame.spectatorCount;
        this.players = [...frame.players];
        this.overlays.refreshDisplayNames();
        this.emitState();
        return;
      }

      case 'pendingCommands': {
        if (frame.branchId !== this.branchId || frame.tick <= this.appliedTick) {
          return;
        }
        this.overlays.applyAuthoritativePausedCommands(
          frame.commands,
          this.appliedTick,
        );
        return;
      }

      case 'peerCursor': {
        this.overlays.applyPeerCursor(
          frame,
          this.slot,
          this.config.width,
          this.config.height,
        );
        return;
      }

      case 'safeSpotDismissed': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        const filtered = this.latestSafeSpots.filter(
          (spot) => spot.id !== frame.safeSpotId,
        );
        if (filtered.length !== this.latestSafeSpots.length) {
          this.latestSafeSpots = filtered;
          this.emitState();
        }
        return;
      }

      case 'roomReset': {
        if (frame.branchId <= this.branchId) {
          return;
        }
        this.applyAuthoritativeRoomReset(frame);
        return;
      }
    }
  }

  private applyAuthoritativeRoomReset(frame: {
    readonly actorSlot: number;
    readonly paused: boolean;
    readonly seed: number;
    readonly branchId: number;
    readonly config: SwarmSimConfig;
  }): void {
    this.seed = frame.seed;
    this.config = frame.config;
    this.branchId = frame.branchId;
    this.serverTick = 0;
    this.appliedTick = 0;
    this.paused = frame.paused;
    this.pausedBySlot = frame.paused && frame.actorSlot >= 1 ? frame.actorSlot : 0;
    this.matchStatus = MATCH_STATUS_ACTIVE;
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.latestSafeSpots = [];
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = MATCH_STATUS_ACTIVE;
    this.latestHashes = null;
    this.jitterBuffer.clear();
    this.overlays.clearAll();

    this.onSessionConfig?.(frame.seed, frame.config);

    this.host.init(frame.seed, frame.config, {
      clockMode: 'remote',
      paused: frame.paused,
    });
    if (frame.branchId > 0) {
      this.host.pushRemoteBranch(frame.branchId, 0, frame.paused);
    }

    this.emitState();
  }

  private applyAuthoritativeRemoteBranch(
    nextBranchId: number,
    targetTick: number,
    paused: boolean,
    actorSlot: number,
  ): void {
    this.branchId = nextBranchId;
    this.serverTick = targetTick;
    this.paused = paused;
    this.pausedBySlot = paused && actorSlot >= 1 ? actorSlot : 0;
    this.matchStatus = MATCH_STATUS_ACTIVE;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = MATCH_STATUS_ACTIVE;
    this.latestHashes = null;
    this.latestSafeSpots = this.latestSafeSpots
      .filter((spot) => spot.tick < targetTick)
      .map((spot) => ({ ...spot, branchId: nextBranchId }));
    this.jitterBuffer.clear();
    this.overlays.clearPendingBlueprints();

    const tel = this.host.getTelemetry();
    const canBranchLocally =
      tel !== null &&
      targetTick >= tel.minReplayableTick &&
      targetTick <= tel.maxRecordedTick;

    if (canBranchLocally) {
      this.host.pushRemoteBranch(nextBranchId, targetTick, paused);
      this.appliedTick = targetTick;
      this.emitState();
      return;
    }

    // Late-joining peer rewound prior to its local snapshot floor -> re-hydrate from catch-up endpoint
    const activeRoom = this.roomId;
    const epoch = this.connectionEpoch;
    if (activeRoom !== null) {
      this.hydrating = true;
      this.preHydrationFrames = [];
      void this.fetchCatchupBundle(activeRoom, false)
        .then(async (bundle) => {
          if (epoch !== this.connectionEpoch) return;
          await this.hydrateWorkerFromBundle(activeRoom, bundle, epoch);
          if (epoch !== this.connectionEpoch) return;
          this.hydrating = false;
          const queued = this.preHydrationFrames;
          this.preHydrationFrames = [];
          for (let i = 0; i < queued.length; i++) {
            const raw = queued[i];
            if (raw !== undefined) {
              this.processDecodedServerFrame(raw);
            }
          }
          this.emitState();
        })
        .catch((err: unknown) => {
          if (epoch !== this.connectionEpoch) return;
          this.hydrating = false;
          this.preHydrationFrames = [];
          const msg = err instanceof Error ? err.message : String(err);
          this.reportError(`Rewind re-hydration failed: ${msg}`);
        });
    }
  }

  private reportError(message: string): void {
    this.lastError = message;
    this.emitState();
    this.onError?.(message);
  }

  private clearActiveSessionState(
    options: {
      readonly closeSocketReason?: string;
      readonly gateRejectMessage?: string;
    } = {},
  ): void {
    this.tabTokenLease.cancelPendingProbes();
    this.tabTokenLease.clearClaim();
    this.jitterBuffer.clear();
    this.hydrating = false;
    this.preHydrationFrames = [];
    this.latestHashes = null;
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    if (this.hydrationGate !== null && !this.hydrationGate.settled) {
      this.hydrationGate.settled = true;
      const gate = this.hydrationGate;
      this.hydrationGate = null;
      if (options.gateRejectMessage !== undefined) {
        gate.reject(new Error(options.gateRejectMessage));
      }
    } else {
      this.hydrationGate = null;
    }
    if (this.socket !== null) {
      const sock = this.socket;
      this.socket = null;
      if (options.closeSocketReason !== undefined) {
        sock.close(1000, options.closeSocketReason);
      }
    }
    this.slot = 0;
    this.role = null;
    this.playerUid = null;
    this.connectedMask = 0;
    this.uploaderSlot = 0;
    this.pausedBySlot = 0;
    this.spectatorCount = 0;
    this.players = [];
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.overlays.clearAll();
  }

  private disconnectInternal(emit: boolean): void {
    this.connectionEpoch++;
    this.clearActiveSessionState({
      closeSocketReason: 'Client left room',
      gateRejectMessage: 'RoomClient disconnected during hydration',
    });
    this.phase = 'disconnected';
    this.roomId = null;
    this.sessionToken = null;
    this.latestSafeSpots = [];
    this.lastError = null;
    if (emit) {
      this.emitState();
    }
  }

  private emitState(): void {
    if (!this.disposed) {
      this.onStateChange?.(this.getState());
    }
  }
}
