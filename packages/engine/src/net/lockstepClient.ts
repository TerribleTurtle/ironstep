import {
  NET_TUNING,
  countMaskBits,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  hasSlotInMask,
  hexToBytes,
  isValidRoomId,
  resolveLockstepTickIntervals,
  toUint8Array,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  CatchupSnapshotCompression,
  CatchupTickEntry,
  DefaultDigestSlotLabel,
  RewindProposalReason,
  RoomCatchupBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  ServerDesyncAlertPayload,
  ServerRewindProposalPayload,
} from '../protocol/index.ts';
import type { ReplayCodec } from '../sim/replayCodec.ts';
import { DEFAULT_TICK_HZ, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  PeerLinkState,
  PeerLinkStatus,
  PeerLinkTransport,
  RollbackConfig,
  RollbackNetMetrics,
  StateDigest,
} from '../sim/types.ts';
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
import { ClientCheckpointCoordinator } from './clientCheckpointCoordinator.ts';
import { buildDesyncBugBundle, buildFullReplay } from './clientDiagnostics.ts';
import { ClientLifecycleMachine } from './clientLifecycle.ts';
import { ClientP2pController, byteArraysEqual } from './clientP2pController.ts';
import { createClientSessionState } from './clientSessionState.ts';
import {
  HydrationGate,
  deduplicateSafeSpots,
  fetchCatchupBundle as fetchCatchupBundleRequest,
  hydrateCatchupBundle,
  normalizeCatchupRewindProposal,
} from './hydrationGate.ts';
import { TickJitterBuffer } from './jitterBuffer.ts';
import { defaultNowMs } from './monotonicClock.ts';
import { RollbackClockController } from './rollbackClock.ts';
import { TabTokenLease } from './tabTokenLease.ts';
import { isRollbackSimHost } from './types.ts';
import type {
  ClientDiagnosticBugBundle,
  ExportedLockstepReplay,
  LockstepClientAdapter,
  LockstepClientOptions,
  LockstepClientState,
  LockstepOverlayClearScope,
  LockstepSimHost,
  LockstepSyncMode,
  RollbackSimHost,
} from './types.ts';

export type {
  ClientDiagnosticBugBundle,
  ExportedLockstepReplay,
  LockstepClientAdapter,
  LockstepClientOptions,
  LockstepClientState,
  LockstepLobbyState,
  LockstepOverlayClearScope,
  LockstepP2pOptions,
  LockstepSimExportView,
  LockstepSimHost,
  LockstepSimTelemetryView,
  LockstepSyncMode,
  RollbackSimHost,
  RoomConnectionPhase,
} from './types.ts';

export const DEFAULT_CLOCK_PING_INTERVAL_MS = 500 as const;
export const MIN_CLOCK_PING_INTERVAL_MS = 250 as const;

/**
 * Reusable genre-agnostic client lockstep room coordinator binding `LockstepRoomDO`
 * WebSockets & binary catch-up routes to `WorkerHost`, a `20..60 Hz` drift-corrected
 * `TickJitterBuffer`, cross-tab token leasing, and `tickHz`-scaled heartbeats/snapshots.
 */
export class LockstepClient<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomS2C = never,
> {
  private readonly host:
    | LockstepSimHost<TConfig, TCmd>
    | RollbackSimHost<TConfig, TCmd>;
  private readonly rollbackHost: RollbackSimHost<TConfig, TCmd> | null;
  private readonly syncMode: LockstepSyncMode;
  private readonly rollbackConfig: RollbackConfig | undefined;
  private readonly clockPingIntervalMs: number;
  private readonly nowFn: () => number;
  private readonly scheduleIntervalFn: (cb: () => void, intervalMs: number) => () => void;
  private readonly rollbackClock: RollbackClockController;
  private readonly onPeerLinkStateChange:
    | ((peer: PeerLinkState, allPeers: readonly PeerLinkState[]) => void)
    | undefined;
  private readonly adapter: LockstepClientAdapter<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomS2C
  >;
  private readonly baseOrigin: string;
  private readonly fetchFn: RoomFetchFn;
  private readonly openSocketFn: OpenRoomSocketFn;
  private readonly catchupSnapshotCompression: CatchupSnapshotCompression;
  private readonly snapshotUploadCompression: CatchupSnapshotCompression;
  private readonly maxSnapshotBytes: number;
  private serverSupportsLz4SnapshotUpload = false;
  private serverMaxSnapshotBytes: number = NET_TUNING.maxSnapshotBytes;
  private serverSnapshotUploadChunkBytes = 0;
  private readonly defaultTickHz: number;
  private readonly pinnedTickHz: number | undefined;
  private readonly explicitHeartbeatIntervalTicks: number | undefined;
  private readonly explicitSnapshotUploadIntervalTicks: number | undefined;
  private readonly readStoredToken: ((roomId: string) => string | null) | undefined;
  private readonly writeStoredToken:
    | ((roomId: string, token: string) => void)
    | undefined;
  private readonly onStateChange:
    | ((state: LockstepClientState<TConfig, TSlotLabel, TMatchStatus>) => void)
    | undefined;
  private readonly onSessionConfig:
    | ((seed: number, config: TConfig) => void)
    | undefined;
  private readonly onError: ((message: string) => void) | undefined;
  private readonly onDrainedTickCommands:
    | ((commands: readonly TCmd[]) => void)
    | undefined;
  private readonly onSimFrameApplied: ((appliedTick: number) => void) | undefined;
  private readonly onAuthoritativePausedCommands:
    | ((commands: readonly TCmd[], appliedTick: number) => void)
    | undefined;
  private readonly onPauseTransition:
    | ((paused: boolean, appliedTick: number) => void)
    | undefined;
  private readonly onPlayerDirectoryUpdated:
    | ((players: readonly RoomPlayerProfile[]) => void)
    | undefined;
  private readonly onClearOverlays:
    | ((scope: LockstepOverlayClearScope) => void)
    | undefined;
  private readonly onCustomServerFrame:
    | ((
        frame: TCustomS2C,
        state: LockstepClientState<TConfig, TSlotLabel, TMatchStatus>,
      ) => void)
    | undefined;
  private readonly p2p: ClientP2pController<TConfig, TCmd>;
  private readonly checkpoints: ClientCheckpointCoordinator<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus
  >;
  private roomPlayerCount = 0;

  private readonly tabTokenLease: TabTokenLease;
  private readonly jitterBuffer: TickJitterBuffer<TCmd>;
  private readonly lifecycle = new ClientLifecycleMachine();

  private roomId: string | null = null;
  private sessionToken: string | null = null;
  private slot = 0;
  private role: RoomRole | null = null;
  private playerUid: string | null = null;
  private connectedMask = 0;
  private uploaderSlot = 0;
  private simVersion: string;
  private seed = 1337;
  private config: TConfig;
  private branchId = 0;
  private serverTick = 0;
  private appliedTick = 0;
  private paused = false;
  private pausedBySlot = 0;
  private matchStatus: TMatchStatus;
  private spectatorCount = 0;
  private players: RoomPlayerProfile[] = [];
  private usedSnapshotFallback = false;
  private hydratedSnapshotTick: number | null = null;
  private latestSafeSpots: RoomSafeSpotRecord[] = [];
  private rewindProposal: ServerRewindProposalPayload | null = null;
  private desyncAlert: ServerDesyncAlertPayload<TSlotLabel> | null = null;
  private lobbyInLobby = false;
  private lobbyReadyMask = 0;
  private lobbyCountdownMs = 0;
  private lobbyCountdownSyncedAtMs = 0;
  private lastError: string | null = null;

  private readonly hydrationGate = new HydrationGate();

  private cancelClockPingInterval: (() => void) | null = null;
  private nextClockPingSeq = 1;
  private readonly peerLinkStates = new Map<number, PeerLinkState>();

  public constructor(
    host: LockstepSimHost<TConfig, TCmd> | RollbackSimHost<TConfig, TCmd>,
    adapter: LockstepClientAdapter<
      TConfig,
      TCmd,
      TSlotLabel,
      TMatchStatus,
      TCustomS2C
    >,
    options: LockstepClientOptions<
      TConfig,
      TCmd,
      TSlotLabel,
      TMatchStatus,
      TCustomS2C
    > = {},
  ) {
    const syncMode: LockstepSyncMode = options.syncMode ?? 'lockstep';
    const rollbackHost = isRollbackSimHost(host) ? host : null;
    if (syncMode === 'rollback' && rollbackHost === null) {
      throw new Error(
        'LockstepClient syncMode="rollback" requires a RollbackSimHost (such as WorkerHost or DirectSimHost)',
      );
    }

    this.host = host;
    this.rollbackHost = rollbackHost;
    this.syncMode = syncMode;
    this.rollbackConfig = options.rollback;
    const rawPingMs = options.clockPingIntervalMs ?? DEFAULT_CLOCK_PING_INTERVAL_MS;
    this.clockPingIntervalMs = Math.max(
      MIN_CLOCK_PING_INTERVAL_MS,
      Number.isFinite(rawPingMs) ? Math.trunc(rawPingMs) : DEFAULT_CLOCK_PING_INTERVAL_MS,
    );
    this.nowFn = options.now ?? defaultNowMs;
    this.scheduleIntervalFn =
      options.scheduleInterval ??
      ((cb, intervalMs) => {
        const id = globalThis.setInterval(cb, intervalMs);
        return () => {
          globalThis.clearInterval(id);
        };
      });
    this.onPeerLinkStateChange = options.onPeerLinkStateChange;
    this.adapter = adapter;
    this.baseOrigin = options.baseOrigin ?? resolveDefaultOrigin();
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.openSocketFn = options.openSocketFn ?? defaultOpenBrowserSocket;
    this.catchupSnapshotCompression = options.catchupSnapshotCompression ?? 'none';
    this.snapshotUploadCompression = options.snapshotUploadCompression ?? 'none';
    const rawMaxSnap = options.maxSnapshotBytes ?? NET_TUNING.maxSnapshotBytes;
    if (
      !Number.isInteger(rawMaxSnap) ||
      rawMaxSnap < 1024 ||
      rawMaxSnap > NET_TUNING.maxChunkedSnapshotBytes
    ) {
      throw new RangeError(
        `LockstepClient maxSnapshotBytes must be an integer in 1024..${NET_TUNING.maxChunkedSnapshotBytes}, got ${options.maxSnapshotBytes}`,
      );
    }
    this.maxSnapshotBytes = rawMaxSnap;
    this.defaultTickHz = validateTickHz(adapter.defaultTickHz ?? DEFAULT_TICK_HZ);
    this.pinnedTickHz =
      options.tickHz !== undefined ? validateTickHz(options.tickHz) : undefined;
    this.explicitHeartbeatIntervalTicks =
      options.heartbeatIntervalTicks !== undefined
        ? Math.max(1, options.heartbeatIntervalTicks)
        : undefined;
    this.explicitSnapshotUploadIntervalTicks =
      options.snapshotUploadIntervalTicks !== undefined
        ? Math.max(1, options.snapshotUploadIntervalTicks)
        : undefined;
    this.readStoredToken = options.readStoredToken;
    this.writeStoredToken = options.writeStoredToken;
    this.onStateChange = options.onStateChange;
    this.onSessionConfig = options.onSessionConfig;
    this.onError = options.onError;
    this.onDrainedTickCommands = options.onDrainedTickCommands;
    this.onSimFrameApplied = options.onSimFrameApplied;
    this.onAuthoritativePausedCommands = options.onAuthoritativePausedCommands;
    this.onPauseTransition = options.onPauseTransition;
    this.onPlayerDirectoryUpdated = options.onPlayerDirectoryUpdated;
    this.onClearOverlays = options.onClearOverlays;
    this.onCustomServerFrame = options.onCustomServerFrame;

    this.simVersion = adapter.simVersion ?? '0.1.0';
    this.config = adapter.createDefaultConfig();
    this.matchStatus = adapter.activeMatchStatus;

    const session = createClientSessionState<TConfig, TMatchStatus>({
      disposed: () => this.lifecycle.isDisposed(),
      connected: () => this.isConnected(),
      hydrating: () => this.lifecycle.isHydrating(),
      inLobby: () => this.lobbyInLobby,
      paused: () => this.paused,
      socket: () => this.lifecycle.getSocket(),
      activePlayerSocket: () => this.getActivePlayerSocket(),
      roomId: () => this.roomId,
      sessionToken: () => this.sessionToken,
      slot: () => this.slot,
      spectator: () => this.role === 'spectator',
      uploaderSlot: () => this.uploaderSlot,
      spectatorCount: () => this.spectatorCount,
      branchId: () => this.branchId,
      appliedTick: () => this.appliedTick,
      connectedMask: () => this.connectedMask,
      effectivePlayerCount: () => this.getEffectivePlayerCount(),
      config: () => this.config,
      matchStatus: () => this.matchStatus,
      hostClockMode: () => this.resolveHostClockMode(),
      heartbeatIntervalTicks: () => this.getHeartbeatIntervalTicks(),
      snapshotUploadIntervalTicks: () => this.getSnapshotUploadIntervalTicks(),
    });

    this.p2p = new ClientP2pController<TConfig, TCmd>({
      p2pOption: options.p2p,
      protocol: adapter.protocol,
      rollbackConfig: options.rollback,
      rollbackHost,
      nowFn: this.nowFn,
      scheduleIntervalFn: this.scheduleIntervalFn,
      scheduleTimeoutFn: options.scheduleTimeout,
      session,
      sendRtcSignal: (toSlot, signalKind, payload) => {
        const sock = this.getActivePlayerSocket();
        if (sock === null) return;
        sock.send(
          this.adapter.protocol.encodeClientRtcSignalFrame({
            branchId: this.branchId,
            toSlot,
            signalKind,
            payload,
          }),
        );
      },
      dispatchAuthoritativeTick: (tick, commands) =>
        this.dispatchAuthoritativeTick(tick, commands),
      confirmAlreadyDrainedLockstepTick: (tick, commands) => {
        this.onDrainedTickCommands?.(commands);
        this.host.pushRemoteTick(this.branchId, tick, commands, {
          confirmed: true,
        });
      },
      onFlushVerifiedPendingFrames: () =>
        this.checkpoints.flushVerifiedPendingFrames(),
      onMismatchRehydrationReset: () => {
        this.jitterBuffer.clear();
        this.checkpoints.clearPendingUnverified();
      },
      onTriggerCanonicalRehydration: () => {
        this.startAsyncRehydration({
          errorPrefix: 'Canonical re-hydration failed',
          guardAlreadyHydrating: true,
          disconnectOnError: true,
        });
      },
      onRefreshPeerLinkStates: () => this.refreshPeerLinkStates(),
      onReportError: (msg) => this.reportError(msg),
      onPeerInputHint: options.onPeerInputHint,
      onPeerDemoted: options.onPeerDemoted,
      onCustomPeerFrame:
        options.onCustomPeerFrame !== undefined
          ? (senderSlot, customOpcode, payload) => {
              options.onCustomPeerFrame?.(
                senderSlot,
                customOpcode,
                payload,
                this.getState(),
              );
            }
          : undefined,
      onBudgetWarning: options.onBudgetWarning,
    });

    this.checkpoints = new ClientCheckpointCoordinator<
      TConfig,
      TCmd,
      TSlotLabel,
      TMatchStatus
    >({
      host,
      baseOrigin: this.baseOrigin,
      fetchFn: this.fetchFn,
      activeMatchStatus: adapter.activeMatchStatus,
      autoUploadSnapshots: options.autoUploadSnapshots ?? true,
      autoFreezeDesyncBundle: options.autoFreezeDesyncBundle ?? true,
      onDesyncBundleFrozen: options.onDesyncBundleFrozen,
      session,
      isAwaitingMismatchRehydration: () =>
        this.p2p.isAwaitingMismatchRehydration(),
      isTickUnverifiedByGossip: (tick, treatZeroAsUnverified) =>
        this.p2p.isTickUnverifiedByGossip(tick, treatZeroAsUnverified),
      getHighestWsVerifiedTick: () => this.p2p.getHighestWsVerifiedTick(),
      encodeClientHeartbeatFrame: (input) =>
        this.adapter.protocol.encodeClientHeartbeatFrame(input),
      getEffectiveSnapshotUploadCompression: () =>
        this.snapshotUploadCompression === 'lz4' &&
        this.serverSupportsLz4SnapshotUpload
          ? 'lz4'
          : 'none',
      getSnapshotUploadChunkBytes: () => this.serverSnapshotUploadChunkBytes,
      getEffectiveMaxSnapshotBytes: () =>
        Math.min(this.maxSnapshotBytes, this.serverMaxSnapshotBytes),
      encodeClientSnapshotUploadFrame: (input, options) =>
        this.adapter.protocol.encodeClientSnapshotUploadFrame(input, options),
      encodeClientSnapshotUploadChunkFrames: (input, options) =>
        this.adapter.protocol.encodeClientSnapshotUploadChunkFrames(input, options),
      parseRoomBugBundle: (raw) => this.adapter.protocol.parseRoomBugBundle(raw),
      onConfirmedAppliedTick: (verifiedTick, resolvedStatus) => {
        this.appliedTick = verifiedTick;
        this.p2p.pruneSeenPeerHintsThrough(verifiedTick);
        const prevMatchStatus = this.matchStatus;
        this.matchStatus = resolvedStatus;
        if (prevMatchStatus !== resolvedStatus) {
          this.syncClockPingLoop();
        }
        this.onSimFrameApplied?.(this.appliedTick);
      },
      onMatchStatusUpdate: (resolvedStatus) => {
        this.matchStatus = resolvedStatus;
        this.syncClockPingLoop();
      },
    });

    this.tabTokenLease = new TabTokenLease({
      createTabChannel: options.createTabChannel,
      tabProbeTimeoutMs: options.tabProbeTimeoutMs,
      channelName: adapter.tabChannelName,
      messagePrefix: adapter.tabMessagePrefix,
    });

    const initialHz = this.resolveEffectiveTickHz();
    this.rollbackClock = new RollbackClockController({
      tickHz: initialHz,
      ...(options.rollback?.maxRollbackFrames !== undefined
        ? { maxRollbackFrames: options.rollback.maxRollbackFrames }
        : {}),
      ...(options.rollback?.inputDelayTicks !== undefined
        ? { fixedInputDelayTicks: options.rollback.inputDelayTicks }
        : {}),
      ...(options.autoInputDelay !== undefined
        ? { autoInputDelay: options.autoInputDelay }
        : {}),
    });
    this.jitterBuffer = new TickJitterBuffer<TCmd>(
      options.jitterBufferTicks ?? NET_TUNING.jitterBufferTicks,
      {
        isDisposed: () => this.lifecycle.isDisposed(),
        onDrainSingle: (entry) => {
          this.p2p.recordDrainedRemoteTick(entry.tick);
          const isVerified = entry.tick <= this.p2p.getHighestWsVerifiedTick();
          if (isVerified) {
            this.onDrainedTickCommands?.(entry.commands);
          }
          this.host.pushRemoteTick(this.branchId, entry.tick, entry.commands, {
            confirmed: isVerified,
          });
        },
        onDrainBatch: (batch) => {
          const drainBranchId = this.branchId;
          const hbInterval = this.getHeartbeatIntervalTicks();
          const snapInterval = this.getSnapshotUploadIntervalTicks();
          const flushVerifiedSlice = (segment: readonly CatchupTickEntry<TCmd>[]): void => {
            if (segment.length === 1 && segment[0] !== undefined) {
              this.host.pushRemoteTick(
                drainBranchId,
                segment[0].tick,
                segment[0].commands,
                { confirmed: true },
              );
            } else if (segment.length > 0) {
              this.host.pushRemoteCatchup(drainBranchId, segment);
            }
          };
          let sliceStart = 0;
          for (let i = 0; i < batch.length; i++) {
            if (this.lifecycle.isDisposed() || this.branchId !== drainBranchId) {
              return;
            }
            const entry = batch[i];
            if (entry === undefined) continue;
            this.p2p.recordDrainedRemoteTick(entry.tick);
            const highestVerified = this.p2p.getHighestWsVerifiedTick();
            if (entry.tick <= highestVerified) {
              this.onDrainedTickCommands?.(entry.commands);
            }
            if (entry.tick > highestVerified) {
              if (sliceStart < i) {
                flushVerifiedSlice(batch.slice(sliceStart, i));
              }
              this.host.pushRemoteTick(
                drainBranchId,
                entry.tick,
                entry.commands,
                { confirmed: false },
              );
              sliceStart = i + 1;
              continue;
            }
            const isCheckpointTick =
              entry.tick > 0 &&
              (entry.tick % hbInterval === 0 || entry.tick % snapInterval === 0);
            if (isCheckpointTick && i < batch.length - 1) {
              flushVerifiedSlice(batch.slice(sliceStart, i + 1));
              sliceStart = i + 1;
            }
          }
          if (this.lifecycle.isDisposed() || this.branchId !== drainBranchId) {
            return;
          }
          if (sliceStart < batch.length) {
            flushVerifiedSlice(sliceStart === 0 ? batch : batch.slice(sliceStart));
          }
        },
      },
      {
        tickHz: initialHz,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.scheduleTimeout !== undefined
          ? { scheduleTimeout: options.scheduleTimeout }
          : {}),
      },
    );
  }

  private resolveEffectiveTickHz(): number {
    if (this.pinnedTickHz !== undefined) {
      return this.pinnedTickHz;
    }
    return validateTickHz(this.config.tickHz ?? this.defaultTickHz);
  }

  private getHeartbeatIntervalTicks(): number {
    if (this.explicitHeartbeatIntervalTicks !== undefined) {
      return this.explicitHeartbeatIntervalTicks;
    }
    return resolveLockstepTickIntervals(this.resolveEffectiveTickHz())
      .heartbeatIntervalTicks;
  }

  private getSnapshotUploadIntervalTicks(): number {
    if (this.explicitSnapshotUploadIntervalTicks !== undefined) {
      return this.explicitSnapshotUploadIntervalTicks;
    }
    return resolveLockstepTickIntervals(this.resolveEffectiveTickHz())
      .snapshotUploadIntervalTicks;
  }

  private syncJitterBufferTickHz(): void {
    const hz = this.resolveEffectiveTickHz();
    this.jitterBuffer.setTickHz(hz);
    this.rollbackClock.updateTickHz(hz);
  }

  /**
   * Single routing gate for all 5 host init / initFromSnapshot sites:
   * spectators ALWAYS run in zero-rollback `'remote'` mode at 1x CPU; active players
   * in `syncMode: 'rollback'` rooms run in `'rollback'` mode.
   */
  private resolveHostClockMode(): ClockMode {
    if (
      this.syncMode === 'rollback' &&
      this.rollbackHost !== null &&
      this.role !== 'spectator' &&
      this.slot >= 1
    ) {
      return 'rollback';
    }
    return 'remote';
  }

  private buildActiveRollbackConfig(): RollbackConfig {
    return {
      ...this.rollbackConfig,
      localPlayerSlot: this.slot,
      inputDelayTicks: this.rollbackClock.getInputDelayTicks(),
    };
  }

  private initHostSession(seed: number, config: TConfig, paused: boolean): number {
    const clockMode = this.resolveHostClockMode();
    if (clockMode === 'rollback' && this.rollbackHost !== null) {
      return this.rollbackHost.init(seed, config, {
        clockMode: 'rollback',
        paused,
        rollback: this.buildActiveRollbackConfig(),
      });
    }
    return this.host.init(seed, config, {
      clockMode: 'remote',
      paused,
    });
  }

  private initHostFromSnapshotSession(
    seed: number,
    config: TConfig,
    options: {
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly CatchupTickEntry<TCmd>[];
      readonly paused?: boolean;
      readonly transferSnapshot?: boolean;
    },
  ): number {
    const clockMode = this.resolveHostClockMode();
    if (clockMode === 'rollback' && this.rollbackHost !== null) {
      return this.rollbackHost.initFromSnapshot(seed, config, {
        ...options,
        clockMode: 'rollback',
        rollback: this.buildActiveRollbackConfig(),
      });
    }
    return this.host.initFromSnapshot(seed, config, {
      ...options,
      clockMode: 'remote',
    });
  }

  public getRollbackNetMetrics(): RollbackNetMetrics | null {
    if (this.resolveHostClockMode() !== 'rollback' || !this.lifecycle.isConnected()) {
      return null;
    }
    const tel = this.host.getTelemetry();
    const rb = tel?.rollback;
    const confirmedTick = rb?.confirmedTick ?? tel?.confirmedTick ?? this.appliedTick;
    const predictedTick = rb?.predictedTick ?? tel?.tick ?? this.appliedTick;
    const ticksBehind = Math.max(0, this.serverTick - confirmedTick);
    const localConnected = hasSlotInMask(this.connectedMask, this.slot);
    return {
      rttMs: this.rollbackClock.getRttMs(),
      jitterMs: this.rollbackClock.getJitterMs(),
      clockOffsetMs: this.rollbackClock.getClockOffsetMs(),
      clockDilationPct: this.rollbackClock.getClockDilationPct(),
      inputDelayTicks: rb?.inputDelayTicks ?? this.rollbackClock.getInputDelayTicks(),
      confirmedTick,
      predictedTick,
      predictionFrames: rb?.predictionFrames ?? Math.max(0, predictedTick - confirmedTick),
      rollbackCount: rb?.rollbackCount ?? 0,
      lastRollbackDepth: rb?.lastRollbackDepth ?? 0,
      maxRollbackDepth: rb?.maxRollbackDepth ?? 0,
      mispredictionCount: rb?.mispredictionCount ?? 0,
      peerLinkStatus: this.rollbackClock.classifyPeerLink(localConnected, ticksBehind),
    };
  }

  public getPeerLinkStates(): readonly PeerLinkState[] {
    return Array.from(this.peerLinkStates.values()).sort((a, b) => a.slot - b.slot);
  }

  public isP2pEnabled(): boolean {
    return this.p2p.isEnabled();
  }

  /** Toggle opt-in `2–4P` WebRTC P2P transport at runtime without reconnecting WS. */
  public setP2pEnabled(enabled: boolean): void {
    this.p2p.setEnabled(enabled);
  }

  /**
   * Return `true` strictly when every other connected player in a `2..maxPlayers` room
   * has an open P2P DataChannel AND zero spectators are present, allowing `0`-quota
   * `RTC_P2P_CUSTOM` frames (e.g. cursors) to bypass the WS relay safely.
   */
  public hasFullP2pCoverage(): boolean {
    return this.p2p.hasFullCoverage();
  }

  /**
   * Send a game-defined `RTC_P2P_CUSTOM` (`0xd5`) binary frame directly over open P2P
   * DataChannel(s) (`targetSlot` for unicast or omit for all open peers).
   */
  public sendCustomPeerFrame(
    customOpcode: number,
    payload: Uint8Array,
    targetSlot?: number,
  ): boolean {
    return this.p2p.sendCustomPeerFrame(customOpcode, payload, targetSlot);
  }

  public isConnected(): boolean {
    return this.lifecycle.isConnected();
  }

  public isActiveOrConnecting(): boolean {
    return this.lifecycle.isActiveOrConnecting();
  }

  public getSessionToken(): string | null {
    return this.sessionToken;
  }

  public hasActivePlayerSocket(): boolean {
    return this.getActivePlayerSocket() !== null;
  }

  public hasActiveHostSocket(): boolean {
    return (
      this.lifecycle.getReadySocket() !== null &&
      this.slot === 1 &&
      this.role === 'host'
    );
  }

  public getSlot(): number {
    return this.slot;
  }

  public getBranchId(): number {
    return this.branchId;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public getAppliedTick(): number {
    return this.appliedTick;
  }

  public getConfig(): TConfig {
    return this.config;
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

  public getState(): LockstepClientState<TConfig, TSlotLabel, TMatchStatus> {
    return {
      phase: this.lifecycle.getPhase(),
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
      lobby: {
        inLobby: this.lobbyInLobby,
        readyMask: this.lobbyReadyMask,
        countdownMs: this.lobbyCountdownMs,
        countdownSyncedAtMs: this.lobbyCountdownSyncedAtMs,
      },
      lastError: this.lastError,
    };
  }

  public async connect(
    rawRoomId: string,
    joinOptions?: TJoinReq,
  ): Promise<LockstepClientState<TConfig, TSlotLabel, TMatchStatus>> {
    if (this.lifecycle.isDisposed()) {
      throw new Error(
        `${this.adapter.clientName ?? 'LockstepClient'} has already been disposed`,
      );
    }
    const roomId = rawRoomId.trim();
    if (!isValidRoomId(roomId)) {
      throw new Error(
        `Invalid room code "${roomId}" (use 3..32 letters, numbers, "-" or "_")`,
      );
    }

    this.disconnectInternal(false);
    const epoch = this.lifecycle.beginConnect();

    this.roomId = roomId;
    this.lastError = null;
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.emitState();

    try {
      const wantsSpectator = joinOptions?.spectator === true;
      let storedToken: string | undefined;
      if (joinOptions?.sessionToken !== undefined) {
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
            () => !this.lifecycle.isCurrentEpoch(epoch),
          );
          if (!this.lifecycle.isCurrentEpoch(epoch)) {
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

      const joinPayload = {
        ...(joinOptions ?? {}),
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
      if (!this.lifecycle.isCurrentEpoch(epoch)) {
        return this.getState();
      }

      const joined = this.adapter.protocol.parseJoinRoomResponse(await joinRes.json());
      this.serverSupportsLz4SnapshotUpload =
        joined.snapshotUploadCompressions?.includes('lz4') === true;
      this.serverMaxSnapshotBytes =
        joined.maxSnapshotBytes ?? NET_TUNING.maxSnapshotBytes;
      this.serverSnapshotUploadChunkBytes =
        joined.snapshotUploadChunkBytes ?? 0;
      const decodedConfig = this.adapter.protocol.decodeConfig(
        hexToBytes(joined.configHex),
      );

      this.sessionToken = joined.sessionToken;
      if (joined.role !== 'spectator') {
        this.tabTokenLease.claim(roomId, joined.sessionToken, true);
      }
      this.slot = joined.slot;
      this.role = joined.role;
      this.playerUid = joined.playerUid;
      this.simVersion = joined.simVersion;
      this.seed = joined.seed;
      this.config = decodedConfig;
      this.syncJitterBufferTickHz();
      this.branchId = joined.branchId;
      this.serverTick = joined.currentTick;
      this.paused = joined.paused;
      this.matchStatus = joined.matchStatus;
      this.lobbyInLobby = joined.inLobby === true;
      this.lobbyReadyMask = 0;
      this.lobbyCountdownMs = 0;
      this.lobbyCountdownSyncedAtMs = 0;
      if (joined.role !== 'spectator') {
        this.writeStoredToken?.(roomId, joined.sessionToken);
      }

      this.lifecycle.beginInitialHydration(epoch);

      const wsOrigin = toWebSocketOrigin(this.baseOrigin);
      const wsUrl = `${wsOrigin}/api/rooms/${encodeURIComponent(roomId)}/ws`;
      const protocols = this.adapter.protocol.buildClientWsProtocols(
        joined.sessionToken,
      );

      const socket = await this.openSocketFn(wsUrl, protocols, {
        onOpen: () => {
          // Wait until hydration completes before transitioning phase -> connected
        },
        onMessage: (data) => {
          if (!this.lifecycle.isCurrentEpoch(epoch)) return;
          this.handleRawSocketMessage(data);
        },
        onClose: (code, reason) => {
          if (!this.lifecycle.isCurrentEpoch(epoch)) return;
          const message = formatDisconnectReason(this.roomId, code, reason);
          if (this.lifecycle.recordCloseDuringConnect(epoch, message)) {
            this.hydrationGate.reject(message);
            return;
          }
          if (this.lifecycle.getPhase() !== 'disconnected') {
            const prevSocket = this.lifecycle.fail(message);
            this.clearActiveSessionState({
              detachedSocket: prevSocket,
              gateRejectMessage: message,
            });
            this.lastError = message;
            this.emitState();
            this.onError?.(message);
          }
        },
        onError: (msg) => {
          if (!this.lifecycle.isCurrentEpoch(epoch)) return;
          this.reportError(msg);
        },
      });

      if (!this.lifecycle.isCurrentEpoch(epoch)) {
        socket.close(1000, 'Superseded');
        return this.getState();
      }
      const closeDuringOpenErr = this.lifecycle.getClosedDuringConnectError(epoch);
      if (closeDuringOpenErr !== null) {
        socket.close(1000, 'Closed during connect');
        throw new Error(closeDuringOpenErr);
      }
      this.lifecycle.attachHydratingSocket(epoch, socket);

      const catchupBundle = await this.fetchCatchupBundle(roomId, false);
      if (!this.lifecycle.isCurrentEpoch(epoch)) {
        return this.getState();
      }
      const closeDuringFetchErr = this.lifecycle.getClosedDuringConnectError(epoch);
      if (closeDuringFetchErr !== null) {
        throw new Error(closeDuringFetchErr);
      }

      await this.hydrateWorkerFromBundle(roomId, catchupBundle, epoch);
      if (!this.lifecycle.isCurrentEpoch(epoch)) {
        return this.getState();
      }
      const closeDuringHydrateErr = this.lifecycle.getClosedDuringConnectError(epoch);
      if (closeDuringHydrateErr !== null) {
        throw new Error(closeDuringHydrateErr);
      }

      const queuedFrames = this.lifecycle.completeInitialHydration(epoch);
      if (queuedFrames === null) {
        return this.getState();
      }
      this.p2p.syncMeshState();

      this.drainPreHydrationFrames(queuedFrames, epoch);
      if (!this.lifecycle.isCurrentEpoch(epoch)) {
        return this.getState();
      }

      this.p2p.syncMeshState();
      this.refreshPeerLinkStates();
      this.syncClockPingLoop();
      this.emitState();
      return this.getState();
    } catch (err: unknown) {
      if (this.lifecycle.isCurrentEpoch(epoch)) {
        const message = err instanceof Error ? err.message : String(err);
        const prevSocket = this.lifecycle.fail(message);
        this.clearActiveSessionState({
          detachedSocket: prevSocket,
          closeSocketReason: 'Connect failed',
        });
        this.latestSafeSpots = [];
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
    if (this.lifecycle.isDisposed()) return;
    const prevSocket = this.lifecycle.dispose();
    this.clearActiveSessionState({
      detachedSocket: prevSocket,
      closeSocketReason: 'Client left room',
      gateRejectMessage: `${this.adapter.clientName ?? 'LockstepClient'} disconnected during hydration`,
    });
    this.roomId = null;
    this.sessionToken = null;
    this.latestSafeSpots = [];
    this.lastError = null;
    this.tabTokenLease.dispose();
  }

  public notifySimFrame(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ): void {
    if (this.lifecycle.isDisposed()) return;

    this.hydrationGate.settle(sessionId);

    if (!this.lifecycle.acceptsSimFrames()) {
      return;
    }

    const tel = this.host.getTelemetry();
    if (tel !== null && tel.clockMode === 'rollback') {
      const confirmed = tel.confirmedTick;
      if (confirmed !== undefined && (tick >>> 0) > (confirmed >>> 0)) {
        // Speculative rollback frames must never drive heartbeats, matchStatus, or snapshot uploads.
        return;
      }
    }

    this.checkpoints.applyConfirmedFrame(tick, branchId, hashes, matchStatus);
  }

  /**
   * Explicitly report an authoritative confirmed tick (e.g. from `SimHost.onConfirmedTick`).
   * Drives confirmed-hash ring, heartbeats, matchStatus transitions, and snapshot uploads.
   */
  public notifyConfirmedTick(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ): void {
    if (this.lifecycle.isDisposed()) return;
    this.hydrationGate.settle(sessionId);
    if (!this.lifecycle.acceptsSimFrames()) {
      return;
    }
    this.checkpoints.applyConfirmedFrame(tick, branchId, hashes, matchStatus);
  }

  public notifySimError(message: string): boolean {
    return this.hydrationGate.reject(message);
  }

  public sendCommands(commands: readonly TCmd[]): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || this.lobbyInLobby || commands.length === 0) {
      return false;
    }

    const isRollbackLive =
      this.resolveHostClockMode() === 'rollback' &&
      !this.paused &&
      this.rollbackHost !== null;
    const targetTick = isRollbackLive
      ? this.resolveOutboundRollbackTargetTick()
      : 0;

    const normalized = commands.map((cmd, idx) => ({
      ...cmd,
      tick: targetTick,
      seq: idx >>> 0,
      playerId: this.slot,
    }));
    const bytes = this.adapter.protocol.encodeClientCommandsFrame(
      {
        branchId: this.branchId,
        tick: targetTick,
        commands: normalized,
      },
      this.config,
    );
    socket.send(bytes);
    if (isRollbackLive && this.rollbackHost !== null) {
      this.rollbackHost.enqueueBatch(normalized, this.branchId);
    }
    if (!this.paused) {
      const hintTick = isRollbackLive
        ? targetTick
        : this.resolveOutboundP2pHintTick();
      const hintCmds = isRollbackLive
        ? normalized
        : normalized.map((cmd) => ({ ...cmd, tick: hintTick }));
      this.p2p.broadcastLocalInput(hintTick, hintCmds);
    }
    return true;
  }

  public sendPause(paused: boolean): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || this.lobbyInLobby) {
      return false;
    }
    socket.send(this.adapter.protocol.encodeClientPauseFrame(this.branchId, paused));
    return true;
  }

  public sendLobbyReady(ready: boolean): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || !this.lobbyInLobby) {
      return false;
    }
    socket.send(
      this.adapter.protocol.encodeClientLobbyReadyFrame(this.branchId, ready),
    );
    return true;
  }

  public sendLobbyConfig(input: {
    readonly seed: number;
    readonly config: TConfig;
  }): boolean {
    const socket = this.getActiveHostSocket();
    if (socket === null || !this.lobbyInLobby) {
      return false;
    }
    socket.send(
      this.adapter.protocol.encodeClientLobbyConfigFrame({
        branchId: this.branchId,
        seed: input.seed >>> 0,
        config: input.config,
      }),
    );
    return true;
  }

  public sendLobbyStart(): boolean {
    const socket = this.getActiveHostSocket();
    if (socket === null || !this.lobbyInLobby) {
      return false;
    }
    socket.send(
      this.adapter.protocol.encodeClientLobbyStartFrame(this.branchId),
    );
    return true;
  }

  public sendReturnToLobby(): boolean {
    const socket = this.getActiveHostSocket();
    if (socket === null || this.lobbyInLobby) {
      return false;
    }
    socket.send(
      this.adapter.protocol.encodeClientReturnToLobbyFrame(this.branchId),
    );
    return true;
  }

  public requestRewind(
    targetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || this.lobbyInLobby) {
      return false;
    }
    const clamped = Math.max(0, Math.min(this.serverTick, Math.trunc(targetTick)));
    socket.send(
      this.adapter.protocol.encodeClientRewindVoteFrame(
        this.branchId,
        clamped,
        pause,
        reason,
      ),
    );
    return true;
  }

  public approvePendingRewind(): boolean {
    if (
      this.rewindProposal === null ||
      this.lobbyInLobby ||
      this.getActivePlayerSocket() === null
    ) {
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
    if (socket === null || this.lobbyInLobby || this.rewindProposal === null) {
      return false;
    }
    socket.send(this.adapter.protocol.encodeClientRewindCancelFrame(this.branchId));
    return true;
  }

  public dismissSafeSpot(safeSpotId: number): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || this.lobbyInLobby) {
      return false;
    }
    const cleanId = safeSpotId >>> 0;
    const next = this.latestSafeSpots.filter((spot) => spot.id !== cleanId);
    if (next.length !== this.latestSafeSpots.length) {
      this.latestSafeSpots = next;
      this.emitState();
    }
    socket.send(
      this.adapter.protocol.encodeClientDismissSafeSpotFrame(this.branchId, cleanId),
    );
    return true;
  }

  /** Send an encoded game-specific binary frame when connected as an active player (`slot >= 1`). */
  public sendCustomPlayerFrame(bytes: Uint8Array): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null) {
      return false;
    }
    socket.send(bytes);
    return true;
  }

  /** Send an encoded game-specific binary frame strictly when connected as the room host (`slot === 1 && role === 'host'`). */
  public sendCustomHostFrame(bytes: Uint8Array): boolean {
    const socket = this.getActiveHostSocket();
    if (socket === null) {
      return false;
    }
    socket.send(bytes);
    return true;
  }

  public async uploadSnapshotNow(): Promise<boolean> {
    return this.checkpoints.executeSnapshotUpload(false);
  }

  public async exportFullReplay(
    explicitReplayCodec?: ReplayCodec<TConfig, TCmd>,
  ): Promise<ExportedLockstepReplay> {
    const exportLocal = this.adapter.exportReplayFromLocalState;
    return buildFullReplay(
      {
        roomId: this.roomId,
        host: this.host,
        replayCodec: this.adapter.replayCodec,
        exportReplayFromLocalState:
          exportLocal !== undefined
            ? (exported) => exportLocal.call(this.adapter, exported)
            : undefined,
        decodeTickCommands: (bytes, tick, config) =>
          this.adapter.protocol.decodeTickCommands(bytes, tick, config),
        fetchCatchupBundle: (roomId, ignoreSnapshots) =>
          this.fetchCatchupBundle(roomId, ignoreSnapshots),
        getLiveSession: () => ({
          simVersion: this.simVersion,
          seed: this.seed,
          config: this.config,
          branchId: this.branchId,
        }),
      },
      explicitReplayCodec,
    );
  }

  /**
   * Return the first `ClientDiagnosticBugBundle` auto-frozen in the background on `desyncAlert`,
   * preserved across reconnects, rewinds, room resets, and disconnects until explicitly cleared.
   */
  public getFrozenDesyncBugBundle(): ClientDiagnosticBugBundle<TSlotLabel> | null {
    return this.checkpoints.getFrozenDesyncBugBundle();
  }

  /**
   * Wait for any in-flight background `desyncAlert` bug-bundle capture to settle and return it.
   */
  public async waitForFrozenDesyncBugBundle(): Promise<
    ClientDiagnosticBugBundle<TSlotLabel> | null
  > {
    return this.checkpoints.waitForFrozenDesyncBugBundle();
  }

  /** Clear the cached auto-frozen desync bundle and re-arm auto-freeze for future alerts. */
  public clearFrozenDesyncBugBundle(): void {
    this.checkpoints.clearFrozenDesyncBugBundle();
  }

  public async exportDesyncBugBundle(): Promise<
    ClientDiagnosticBugBundle<TSlotLabel>
  > {
    if (this.roomId === null) {
      const frozen = await this.waitForFrozenDesyncBugBundle();
      if (frozen !== null) {
        return frozen;
      }
    }
    return buildDesyncBugBundle({
      roomId: this.roomId,
      baseOrigin: this.baseOrigin,
      fetchFn: this.fetchFn,
      sessionToken: this.sessionToken,
      host: this.host,
      parseRoomBugBundle: (raw) => this.adapter.protocol.parseRoomBugBundle(raw),
      getLiveDiagnostics: () => ({
        slot: this.slot,
        branchId: this.branchId,
        appliedTick: this.appliedTick,
        latestHashes: this.checkpoints.getLatestHashes(),
        desyncAlert: this.desyncAlert,
      }),
    });
  }

  // --- Internal Hydration, Guards & Frame Handlers ---

  private getActivePlayerSocket(): RoomSocketConnection | null {
    const socket = this.lifecycle.getReadySocket();
    if (socket === null || this.slot < 1 || this.role === 'spectator') {
      return null;
    }
    return socket;
  }

  private getActiveHostSocket(): RoomSocketConnection | null {
    const socket = this.lifecycle.getReadySocket();
    if (socket === null || this.slot !== 1 || this.role !== 'host') {
      return null;
    }
    return socket;
  }

  private fetchCatchupBundle(
    roomId: string,
    ignoreSnapshots: boolean,
    fromTick?: number,
  ): Promise<RoomCatchupBundle<TConfig, TCmd, TMatchStatus>> {
    return fetchCatchupBundleRequest({
      baseOrigin: this.baseOrigin,
      fetchFn: this.fetchFn,
      decodeCatchupBundle: (bytes) =>
        this.adapter.protocol.decodeCatchupBundle(bytes, {
          maxSnapshotBytes: Math.min(
            this.maxSnapshotBytes,
            this.serverMaxSnapshotBytes,
          ),
        }),
      roomId,
      ignoreSnapshots,
      fromTick,
      snapshotCompression: this.catchupSnapshotCompression,
      sessionToken: this.sessionToken,
    });
  }

  private async hydrateWorkerFromBundle(
    roomId: string,
    bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
    epoch: number,
  ): Promise<void> {
    this.simVersion = bundle.simVersion;
    this.seed = bundle.seed;
    this.config = bundle.config;
    this.syncJitterBufferTickHz();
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
      this.rewindProposal = normalizeCatchupRewindProposal(bundle.rewindProposal);
    }
    this.checkpoints.resetForTimeline(bundle.matchStatus);
    this.p2p.resetVerificationAndHintState(bundle.currentTick, false);
    this.jitterBuffer.clear();
    this.onClearOverlays?.('hydration');

    this.onSessionConfig?.(bundle.seed, bundle.config);

    const result = await hydrateCatchupBundle(this.hydrationGate, bundle, {
      getPreviousSessionId: () => this.host.getTelemetry()?.sessionId ?? 0,
      initHostSession: (seed, config, paused) =>
        this.initHostSession(seed, config, paused),
      initHostFromSnapshotSession: (seed, config, options) =>
        this.initHostFromSnapshotSession(seed, config, options),
      pushRemoteBranch: (branchId, targetTick, paused) =>
        this.host.pushRemoteBranch(branchId, targetTick, paused),
      pushRemoteCatchup: (branchId, entries) =>
        this.host.pushRemoteCatchup(branchId, entries),
      expandCatchupTickEntries: (targetBundle, startAfterTick) =>
        this.adapter.protocol.expandCatchupTickEntries(targetBundle, startAfterTick),
      onClearConfirmedHashes: () => this.checkpoints.clearConfirmedHashes(),
      onClearLatestHashes: () => {
        this.checkpoints.clearLatestHashes();
      },
      isEpochCurrent: () => this.lifecycle.isCurrentEpoch(epoch),
      hasActiveSocket: () => this.lifecycle.getSocket() !== null,
      onSnapshotFallback: () => {
        this.usedSnapshotFallback = true;
      },
      fetchFallbackBundle: () => this.fetchCatchupBundle(roomId, true),
    });

    if (result.status === 'hydrated') {
      this.hydratedSnapshotTick = result.hydratedSnapshotTick;
      this.appliedTick = result.appliedTick;
      this.p2p.setHydratedWatermark(result.appliedTick);
      this.p2p.flushWindows(this.branchId);
      if (result.pausedPendingCommands !== null) {
        this.onAuthoritativePausedCommands?.(
          result.pausedPendingCommands,
          this.appliedTick,
        );
      }
    }
  }

  private drainPreHydrationFrames(
    queued: readonly Uint8Array[],
    epoch: number,
  ): void {
    for (let i = 0; i < queued.length; i++) {
      if (!this.lifecycle.isCurrentEpoch(epoch)) {
        return;
      }
      if (this.lifecycle.isHydrating()) {
        const remaining: Uint8Array[] = [];
        for (let j = i; j < queued.length; j++) {
          const tail = queued[j];
          if (tail !== undefined) {
            remaining.push(tail);
          }
        }
        if (remaining.length > 0) {
          this.lifecycle.prependPreHydrationFrames(remaining);
        }
        return;
      }
      const raw = queued[i];
      if (raw !== undefined) {
        this.processDecodedServerFrame(raw);
      }
    }
  }

  private handleRawSocketMessage(data: ArrayBuffer | Uint8Array | string): void {
    if (typeof data === 'string') {
      return;
    }
    if (!this.lifecycle.acceptsSimFrames()) {
      return;
    }
    const bytes = toUint8Array(data);
    if (this.lifecycle.enqueuePreHydrationFrame(bytes)) {
      return;
    }
    this.processDecodedServerFrame(bytes);
  }

  private processDecodedServerFrame(bytes: Uint8Array): void {
    let tagged;
    try {
      tagged = this.adapter.protocol.decodeServerWsFrameTagged(bytes, this.config);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reportError(`Invalid server frame: ${msg}`);
      return;
    }

    if (tagged.kind === 'custom') {
      this.onCustomServerFrame?.(tagged.frame, this.getState());
      return;
    }

    const frame = tagged.frame;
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
          if (this.lobbyInLobby && (!frame.paused || frame.currentTick > 0)) {
            this.lobbyInLobby = false;
            this.lobbyReadyMask = 0;
            this.lobbyCountdownMs = 0;
            this.lobbyCountdownSyncedAtMs = 0;
          }
          const configOrSeedChanged =
            this.lobbyInLobby &&
            frame.currentTick === 0 &&
            (frame.seed !== this.seed ||
              !byteArraysEqual(
                this.adapter.protocol.encodeConfig(this.config),
                this.adapter.protocol.encodeConfig(frame.config),
              ));
          this.branchId = frame.branchId;
          this.paused = frame.paused;
          this.pausedBySlot = frame.paused ? (frame.pausedBySlot ?? 0) : 0;
          this.matchStatus = frame.matchStatus;
          if (frame.currentTick > this.serverTick) {
            this.serverTick = frame.currentTick;
          }
          if (configOrSeedChanged) {
            this.seed = frame.seed;
            this.config = frame.config;
            this.syncJitterBufferTickHz();
            this.checkpoints.clearPendingUnverified();
            this.p2p.resetVerificationAndHintState(0, false);
            this.p2p.flushWindows(frame.branchId);
            this.onSessionConfig?.(frame.seed, frame.config);
            this.initHostSession(frame.seed, frame.config, frame.paused);
            if (frame.branchId > 0) {
              this.host.pushRemoteBranch(frame.branchId, 0, frame.paused);
            }
          } else {
            this.host.setPaused(frame.paused);
          }
        }
        this.p2p.syncMeshState();
        this.refreshPeerLinkStates();
        this.syncClockPingLoop();
        this.emitState();
        return;
      }

      case 'tick': {
        if (
          frame.branchId !== this.branchId ||
          this.p2p.isAwaitingMismatchRehydration()
        ) {
          return;
        }
        if (this.lobbyInLobby && frame.tick > 0) {
          this.lobbyInLobby = false;
          this.lobbyReadyMask = 0;
          this.lobbyCountdownMs = 0;
          this.lobbyCountdownSyncedAtMs = 0;
          this.syncClockPingLoop();
          this.emitState();
        }
        if (frame.tick > this.serverTick) {
          this.serverTick = frame.tick;
        }
        this.p2p.reconcileAuthoritativeWsTick(frame.tick, frame.commands);
        return;
      }

      case 'pauseState': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        if (this.lobbyInLobby && !frame.paused) {
          this.lobbyInLobby = false;
          this.lobbyReadyMask = 0;
          this.lobbyCountdownMs = 0;
          this.lobbyCountdownSyncedAtMs = 0;
        }
        this.paused = frame.paused;
        this.pausedBySlot = frame.paused ? frame.actorSlot : 0;
        this.matchStatus = frame.matchStatus;
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
        if (frame.paused) {
          this.jitterBuffer.flushAll();
        } else {
          this.onPauseTransition?.(false, this.appliedTick);
        }
        this.host.setPaused(frame.paused);
        this.syncClockPingLoop();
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
        this.roomPlayerCount = frame.playerCount;
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
        this.p2p.syncMeshState();
        this.refreshPeerLinkStates();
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
        this.syncClockPingLoop();
        this.checkpoints.triggerDesyncAutoFreeze(frame);
        const msg = `Desync detected at tick ${frame.tick} (${frame.subsystem}: slot #${frame.slotA} vs #${frame.slotB})`;
        this.reportError(msg);
        return;
      }

      case 'error': {
        this.reportError(frame.message);
        return;
      }

      case 'hashCheck': {
        this.checkpoints.handleHashCheck(frame.branchId, frame.tick);
        return;
      }

      case 'playerDirectory': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.roomPlayerCount = frame.playerCount;
        this.spectatorCount = frame.spectatorCount;
        this.players = [...frame.players];
        this.p2p.syncMeshState();
        this.refreshPeerLinkStates();
        this.onPlayerDirectoryUpdated?.(this.players);
        this.emitState();
        return;
      }

      case 'pendingCommands': {
        if (frame.branchId !== this.branchId || frame.tick <= this.appliedTick) {
          return;
        }
        this.onAuthoritativePausedCommands?.(frame.commands, this.appliedTick);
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

      case 'lobbyState': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.lobbyInLobby = frame.inLobby;
        this.lobbyReadyMask = frame.inLobby ? (frame.readyMask & 0xff) : 0;
        this.lobbyCountdownMs = frame.inLobby ? frame.countdownMs >>> 0 : 0;
        this.lobbyCountdownSyncedAtMs =
          frame.inLobby && frame.countdownMs > 0 ? Date.now() : 0;
        this.syncClockPingLoop();
        this.emitState();
        return;
      }

      case 'lobbyConfig': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.seed = frame.seed;
        this.config = frame.config;
        this.syncJitterBufferTickHz();
        this.checkpoints.clearPendingUnverified();
        this.p2p.resetVerificationAndHintState(0, false);
        this.p2p.flushWindows(this.branchId);
        this.onClearOverlays?.('all');
        this.onSessionConfig?.(frame.seed, frame.config);
        this.initHostSession(frame.seed, frame.config, this.paused);
        if (this.branchId > 0) {
          this.host.pushRemoteBranch(this.branchId, 0, this.paused);
        }
        this.syncClockPingLoop();
        this.emitState();
        return;
      }

      case 'clockPong': {
        if (frame.branchId !== this.branchId || !this.shouldSendClockPing()) {
          return;
        }
        if (frame.serverTick > this.serverTick) {
          this.serverTick = frame.serverTick;
        }
        const tel = this.host.getTelemetry();
        const predictedTick = tel?.rollback?.predictedTick ?? tel?.tick ?? this.appliedTick;
        const sample = this.rollbackClock.recordPong(frame, this.nowFn(), predictedTick);
        if (this.rollbackHost !== null) {
          this.rollbackHost.setClockDilation(sample.rateMultiplier);
          if (sample.inputDelayChanged) {
            this.rollbackHost.setInputDelay(sample.inputDelayTicks);
          }
        }
        this.refreshPeerLinkStates();
        return;
      }

      case 'rtcSignal': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.p2p.handleRtcSignal(frame);
        return;
      }
    }
  }

  private applyAuthoritativeRoomReset(frame: {
    readonly actorSlot: number;
    readonly paused: boolean;
    readonly seed: number;
    readonly branchId: number;
    readonly config: TConfig;
  }): void {
    const activeStatus = this.adapter.activeMatchStatus;
    this.lifecycle.cancelRehydration();
    this.seed = frame.seed;
    this.config = frame.config;
    this.syncJitterBufferTickHz();
    this.branchId = frame.branchId;
    this.serverTick = 0;
    this.appliedTick = 0;
    this.paused = frame.paused;
    this.pausedBySlot = frame.paused && frame.actorSlot >= 1 ? frame.actorSlot : 0;
    this.matchStatus = activeStatus;
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.latestSafeSpots = [];
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.lobbyInLobby = false;
    this.lobbyReadyMask = 0;
    this.lobbyCountdownMs = 0;
    this.lobbyCountdownSyncedAtMs = 0;
    this.checkpoints.resetForTimeline(activeStatus);
    this.p2p.resetVerificationAndHintState(0, true);
    this.p2p.flushWindows(frame.branchId);
    this.rollbackClock.reset();
    this.jitterBuffer.clear();
    this.onClearOverlays?.('all');

    this.onSessionConfig?.(frame.seed, frame.config);

    this.initHostSession(frame.seed, frame.config, frame.paused);
    if (frame.branchId > 0) {
      this.host.pushRemoteBranch(frame.branchId, 0, frame.paused);
    }

    this.syncClockPingLoop();
    this.emitState();
  }

  private applyAuthoritativeRemoteBranch(
    nextBranchId: number,
    targetTick: number,
    paused: boolean,
    actorSlot: number,
  ): void {
    const activeStatus = this.adapter.activeMatchStatus;
    this.branchId = nextBranchId;
    this.serverTick = targetTick;
    this.paused = paused;
    this.pausedBySlot = paused && actorSlot >= 1 ? actorSlot : 0;
    this.matchStatus = activeStatus;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.checkpoints.resetForTimeline(activeStatus);
    this.p2p.resetVerificationAndHintState(targetTick, false);
    this.p2p.flushWindows(nextBranchId);
    this.latestSafeSpots = this.latestSafeSpots
      .filter((spot) => spot.tick < targetTick)
      .map((spot) => ({ ...spot, branchId: nextBranchId }));
    this.jitterBuffer.clear();
    this.onClearOverlays?.('pending_only');

    const tel = this.host.getTelemetry();
    const canBranchLocally =
      tel !== null &&
      targetTick >= tel.minReplayableTick &&
      targetTick <= tel.maxRecordedTick;

    if (canBranchLocally) {
      this.lifecycle.cancelRehydration();
      this.host.pushRemoteBranch(nextBranchId, targetTick, paused);
      this.appliedTick = targetTick;
      this.syncClockPingLoop();
      this.emitState();
      return;
    }

    this.startAsyncRehydration({
      errorPrefix: 'Rewind re-hydration failed',
      guardAlreadyHydrating: false,
      disconnectOnError: true,
      retryCatchupOnce: true,
    });
  }

  private startAsyncRehydration(options: {
    readonly errorPrefix: string;
    readonly guardAlreadyHydrating: boolean;
    readonly disconnectOnError: boolean;
    readonly retryCatchupOnce?: boolean;
  }): void {
    const activeRoom = this.roomId;
    if (activeRoom === null) {
      return;
    }
    const token = this.lifecycle.beginRehydration(options.guardAlreadyHydrating);
    if (token === null) {
      return;
    }
    const { epoch, seq } = token;
    this.stopClockPingLoop();

    const fetchWithOptionalRetry = async (): Promise<
      RoomCatchupBundle<TConfig, TCmd, TMatchStatus>
    > => {
      try {
        return await this.fetchCatchupBundle(activeRoom, false);
      } catch (firstErr: unknown) {
        if (
          options.retryCatchupOnce !== true ||
          !this.lifecycle.isRehydrationCurrent(epoch, seq)
        ) {
          throw firstErr;
        }
        return await this.fetchCatchupBundle(activeRoom, false);
      }
    };

    void fetchWithOptionalRetry()
      .then(async (bundle) => {
        if (!this.lifecycle.isRehydrationCurrent(epoch, seq)) {
          return;
        }
        await this.hydrateWorkerFromBundle(activeRoom, bundle, epoch);
        const queuedFrames = this.lifecycle.completeRehydration(epoch, seq);
        if (queuedFrames === null) {
          return;
        }
        this.drainPreHydrationFrames(queuedFrames, epoch);
        if (!this.lifecycle.isConnectedAtRehydration(epoch, seq)) {
          return;
        }
        this.p2p.syncMeshState();
        this.refreshPeerLinkStates();
        this.syncClockPingLoop();
        this.emitState();
      })
      .catch((err: unknown) => {
        if (!this.lifecycle.isCurrentRehydrationSeq(epoch, seq)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (options.disconnectOnError) {
          const fullMessage = `${options.errorPrefix}: ${msg}`;
          const prevSocket = this.lifecycle.fail(fullMessage);
          this.clearActiveSessionState({
            detachedSocket: prevSocket,
            closeSocketReason: options.errorPrefix,
            gateRejectMessage: fullMessage,
          });
          this.reportError(fullMessage);
        } else {
          this.lifecycle.cancelRehydration();
          this.reportError(`${options.errorPrefix}: ${msg}`);
        }
      });
  }

  private reportError(message: string): void {
    this.lastError = message;
    this.emitState();
    this.onError?.(message);
  }

  private clearActiveSessionState(
    options: {
      readonly detachedSocket?: RoomSocketConnection | null;
      readonly closeSocketReason?: string;
      readonly gateRejectMessage?: string;
    } = {},
  ): void {
    this.tabTokenLease.cancelPendingProbes();
    this.tabTokenLease.clearClaim();
    this.stopClockPingLoop();
    this.p2p.teardownMesh(options.closeSocketReason !== undefined);
    this.p2p.clearWarnedRoomKey();
    this.p2p.resetVerificationAndHintState(0, true);
    this.roomPlayerCount = 0;
    this.serverSupportsLz4SnapshotUpload = false;
    this.serverMaxSnapshotBytes = NET_TUNING.maxSnapshotBytes;
    this.serverSnapshotUploadChunkBytes = 0;
    this.rollbackClock.reset();
    this.peerLinkStates.clear();
    this.jitterBuffer.clear();
    this.checkpoints.resetForSessionClear();
    this.hydrationGate.cancel(options.gateRejectMessage);
    if (
      options.detachedSocket !== undefined &&
      options.detachedSocket !== null &&
      options.closeSocketReason !== undefined
    ) {
      options.detachedSocket.close(1000, options.closeSocketReason);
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
    this.lobbyInLobby = false;
    this.lobbyReadyMask = 0;
    this.lobbyCountdownMs = 0;
    this.lobbyCountdownSyncedAtMs = 0;
    this.onClearOverlays?.('all');
  }

  private disconnectInternal(emit: boolean): void {
    const prevSocket = this.lifecycle.disconnect();
    this.clearActiveSessionState({
      detachedSocket: prevSocket,
      closeSocketReason: 'Client left room',
      gateRejectMessage: `${this.adapter.clientName ?? 'LockstepClient'} disconnected during hydration`,
    });
    this.roomId = null;
    this.sessionToken = null;
    this.latestSafeSpots = [];
    this.lastError = null;
    if (emit) {
      this.emitState();
    }
  }

  private shouldSendClockPing(): boolean {
    return (
      this.lifecycle.getReadySocket() !== null &&
      this.resolveHostClockMode() === 'rollback' &&
      !this.lobbyInLobby &&
      !this.paused &&
      this.matchStatus === this.adapter.activeMatchStatus &&
      this.desyncAlert === null
    );
  }

  private syncClockPingLoop(): void {
    if (!this.shouldSendClockPing()) {
      this.stopClockPingLoop();
      return;
    }
    if (this.cancelClockPingInterval !== null) {
      return;
    }
    this.sendClockPingOnce();
    this.cancelClockPingInterval = this.scheduleIntervalFn(() => {
      if (!this.shouldSendClockPing()) {
        this.stopClockPingLoop();
        return;
      }
      this.sendClockPingOnce();
    }, this.clockPingIntervalMs);
  }

  private stopClockPingLoop(): void {
    if (this.cancelClockPingInterval !== null) {
      const cancel = this.cancelClockPingInterval;
      this.cancelClockPingInterval = null;
      cancel();
    }
  }

  private sendClockPingOnce(): void {
    const socket = this.lifecycle.getReadySocket();
    if (socket === null || !this.shouldSendClockPing()) {
      return;
    }
    const seq = this.nextClockPingSeq;
    this.nextClockPingSeq = ((this.nextClockPingSeq + 1) >>> 0) || 1;
    const clientSendMs = Math.trunc(this.nowFn()) >>> 0;
    socket.send(
      this.adapter.protocol.encodeClientClockPingFrame({
        branchId: this.branchId,
        seq,
        clientSendMs,
      }),
    );
  }

  private refreshPeerLinkStates(): void {
    if (!this.lifecycle.acceptsSimFrames()) {
      return;
    }
    if (this.connectedMask === 0 && this.peerLinkStates.size === 0) {
      // Wait for initial WS_S2C_WELCOME / WS_S2C_PEER_ROSTER roster mask before emitting peer states.
      return;
    }
    const slots = new Set<number>(this.peerLinkStates.keys());
    for (let i = 0; i < this.players.length; i += 1) {
      const p = this.players[i];
      if (p !== undefined && p.slot >= 1) {
        slots.add(p.slot);
      }
    }
    for (let slot = 1; slot <= this.adapter.protocol.maxPlayers; slot += 1) {
      if (hasSlotInMask(this.connectedMask, slot)) {
        slots.add(slot);
      }
    }
    if (this.slot >= 1) {
      slots.add(this.slot);
    }

    const tel = this.host.getTelemetry();
    const confirmedTick = tel?.confirmedTick ?? this.appliedTick;
    const localTicksBehind = Math.max(0, this.serverTick - confirmedTick);
    const rttMs = this.rollbackClock.getRttMs();
    const jitterMs = this.rollbackClock.getJitterMs();

    const changed: PeerLinkState[] = [];
    const localHasP2p = this.p2p.hasAnyOpenPeer();
    for (const slot of slots) {
      const connected = hasSlotInMask(this.connectedMask, slot);
      const isLocal = slot === this.slot;
      const ticksBehind = isLocal ? localTicksBehind : 0;
      const status: PeerLinkStatus = isLocal
        ? this.rollbackClock.classifyPeerLink(connected, ticksBehind)
        : connected
          ? 'nominal'
          : 'disconnected';
      const peerMetrics = !isLocal ? this.p2p.getPeerMetrics(slot) : null;
      const transport: PeerLinkTransport = isLocal
        ? localHasP2p
          ? 'p2p'
          : 'relay'
        : (peerMetrics?.transport ?? 'relay');
      const next: PeerLinkState = {
        slot,
        status,
        connected,
        transport,
        lastConfirmedTick: isLocal ? confirmedTick : this.serverTick,
        ticksBehind,
        rttMs: isLocal ? rttMs : transport === 'p2p' ? (peerMetrics?.rttMs ?? 0) : 0,
        jitterMs: isLocal ? jitterMs : transport === 'p2p' ? (peerMetrics?.jitterMs ?? 0) : 0,
      };
      const prev = this.peerLinkStates.get(slot);
      this.peerLinkStates.set(slot, next);
      if (
        prev === undefined ||
        prev.status !== next.status ||
        prev.connected !== next.connected ||
        prev.transport !== next.transport
      ) {
        changed.push(next);
      }
    }

    if (
      changed.length > 0 &&
      this.onPeerLinkStateChange !== undefined &&
      !this.lifecycle.isDisposed()
    ) {
      const allPeers = this.getPeerLinkStates();
      for (let i = 0; i < changed.length; i += 1) {
        const entry = changed[i];
        if (entry !== undefined) {
          this.onPeerLinkStateChange(entry, allPeers);
        }
      }
    }
  }

  private getEffectivePlayerCount(): number {
    return Math.max(
      this.roomPlayerCount,
      this.players.length,
      countMaskBits(this.connectedMask),
    );
  }

  private resolveOutboundRollbackTargetTick(): number {
    const tel = this.host.getTelemetry();
    const predicted =
      tel?.rollback?.predictedTick ?? tel?.tick ?? this.appliedTick;
    const inputDelay = this.rollbackClock.getInputDelayTicks();
    return (predicted + 1 + inputDelay) >>> 0;
  }

  private resolveOutboundP2pHintTick(): number {
    if (this.resolveHostClockMode() === 'rollback') {
      return this.resolveOutboundRollbackTargetTick();
    }
    return (Math.max(this.serverTick, this.appliedTick) + 1) >>> 0;
  }

  private dispatchAuthoritativeTick(tick: number, commands: readonly TCmd[]): void {
    if (this.resolveHostClockMode() === 'rollback') {
      this.onDrainedTickCommands?.(commands);
      this.host.pushRemoteTick(this.branchId, tick, commands, { confirmed: true });
    } else {
      this.jitterBuffer.enqueue(
        tick,
        commands,
        Math.max(this.appliedTick, this.p2p.getLastDrainedRemoteTick()),
        this.paused,
      );
    }
  }

  private emitState(): void {
    if (!this.lifecycle.isDisposed()) {
      this.onStateChange?.(this.getState());
    }
  }
}
