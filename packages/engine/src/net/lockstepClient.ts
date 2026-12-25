import {
  DEFAULT_RTC_REDUNDANCY_K,
  NET_TUNING,
  countMaskBits,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  hasSlotInMask,
  hexToBytes,
  isValidRoomId,
  resolveLockstepTickIntervals,
  sha256Bytes,
  toUint8Array,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  CatchupTickEntry,
  DefaultDigestSlotLabel,
  RewindProposalReason,
  RoomCatchupBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RtcInputBundleEntry,
  RtcTickBundleEntry,
  ServerDesyncAlertPayload,
  ServerRewindProposalPayload,
} from '../protocol/index.ts';
import { cloneStateDigest } from '../sim/hash.ts';
import type { ReplayCodec } from '../sim/replayCodec.ts';
import { DEFAULT_TICK_HZ, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  DevBudgetAdvisorCallback,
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
import {
  buildDesyncBugBundle,
  buildFullReplay,
  captureFrozenDesyncBugBundle,
} from './clientDiagnostics.ts';
import {
  HydrationGate,
  deduplicateSafeSpots,
  fetchCatchupBundle as fetchCatchupBundleRequest,
  hydrateCatchupBundle,
  normalizeCatchupRewindProposal,
} from './hydrationGate.ts';
import { TickJitterBuffer } from './jitterBuffer.ts';
import { RollbackClockController } from './rollbackClock.ts';
import { DEFAULT_RTC_MAX_PLAYERS, RtcPeerMesh } from './rtcPeerMesh.ts';
import { TabTokenLease } from './tabTokenLease.ts';
import { isRollbackSimHost } from './types.ts';
import type {
  ClientDiagnosticBugBundle,
  ExportedLockstepReplay,
  LockstepClientAdapter,
  LockstepClientOptions,
  LockstepClientState,
  LockstepOverlayClearScope,
  LockstepP2pOptions,
  LockstepSimHost,
  LockstepSyncMode,
  RollbackSimHost,
  RoomConnectionPhase,
  VerifiedHashSample,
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
const CONFIRMED_HASH_RING_SIZE = 64 as const;
const MAX_UNVERIFIED_GOSSIP_TICKS = 16 as const;
const MAX_TRACKED_PEER_HINTS_PER_SLOT = 128 as const;
const DEFAULT_MAX_PEER_HINT_LEAD_TICKS = 32 as const;
const MAX_PEER_HINT_REVISIONS_PER_TICK = 2 as const;
const P2P_INPUT_BUCKET_CAPACITY = 48 as const;
const P2P_INPUT_BUCKET_REFILL_PER_MS = 0.18 as const;
const EMPTY_TICK_COMMANDS_BLOB = new Uint8Array([0]);

interface TrackedPeerHintRevision {
  readonly blob: Uint8Array;
  revisions: number;
}

interface PeerInputTokenBucket {
  tokens: number;
  lastRefillMs: number;
}

interface PendingUnverifiedSimFrame<TMatchStatus extends number> {
  readonly branchId: number;
  readonly tick: number;
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
}

function byteArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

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
  private readonly scheduleTimeoutFn:
    | ((cb: () => void, delayMs: number) => () => void)
    | undefined;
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
  private readonly defaultTickHz: number;
  private readonly pinnedTickHz: number | undefined;
  private readonly explicitHeartbeatIntervalTicks: number | undefined;
  private readonly explicitSnapshotUploadIntervalTicks: number | undefined;
  private readonly autoUploadSnapshots: boolean;
  private readonly autoFreezeDesyncBundle: boolean;
  private readonly onDesyncBundleFrozen:
    | ((bundle: ClientDiagnosticBugBundle<TSlotLabel>) => void)
    | undefined;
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
  private readonly onPeerInputHint:
    | ((senderSlot: number, tick: number, commands: readonly TCmd[]) => void)
    | undefined;
  private readonly onPeerDemoted: ((senderSlot: number) => void) | undefined;
  private readonly onCustomPeerFrame:
    | ((
        senderSlot: number,
        customOpcode: number,
        payload: Uint8Array,
        state: LockstepClientState<TConfig, TSlotLabel, TMatchStatus>,
      ) => void)
    | undefined;
  private readonly onBudgetWarning: DevBudgetAdvisorCallback | undefined;
  private lastWarnedP2pRoomKey: string | null = null;
  private readonly p2pOptions: LockstepP2pOptions;
  private readonly p2pMaxPlayers: number;
  private readonly p2pEnableTickGossip: boolean;
  private p2pEnabled: boolean;
  private p2pMesh: RtcPeerMesh<TConfig, TCmd> | null = null;
  private roomPlayerCount = 0;
  private highestDispatchedTick = 0;
  private highestWsVerifiedTick = 0;
  private lastDrainedRemoteTick = 0;
  private readonly p2pGossipPendingBlobs = new Map<
    number,
    { readonly blob: Uint8Array; readonly senderSlot: number }
  >();
  private readonly pendingUnverifiedFrames = new Map<
    number,
    PendingUnverifiedSimFrame<TMatchStatus>
  >();
  private deferredSnapshotUploadRequested = false;
  private awaitingMismatchRehydration = false;
  private readonly seenPeerHints = new Map<
    number,
    Map<number, TrackedPeerHintRevision>
  >();
  private readonly p2pInputBuckets = new Map<number, PeerInputTokenBucket>();
  private readonly p2pDemotedPeers = new Set<number>();

  private readonly tabTokenLease: TabTokenLease;
  private readonly jitterBuffer: TickJitterBuffer<TCmd>;

  private phase: RoomConnectionPhase = 'disconnected';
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

  private socket: RoomSocketConnection | null = null;
  private hydrating = false;
  private readonly hydrationGate = new HydrationGate();
  private preHydrationFrames: Uint8Array[] = [];

  private lastHeartbeatTick = -1;
  private lastReportedMatchStatus: TMatchStatus;
  private lastUploadedSnapshotTick = -1;
  private uploadInFlight = false;
  private latestHashes: VerifiedHashSample | null = null;
  private lastConfirmedProcessedTick = -1;
  private lastConfirmedProcessedBranch = -1;
  private readonly confirmedHashRing: (VerifiedHashSample | null)[] = new Array<
    VerifiedHashSample | null
  >(CONFIRMED_HASH_RING_SIZE).fill(null);
  private readonly corroboratingTicks = new Set<number>();
  private cancelClockPingInterval: (() => void) | null = null;
  private nextClockPingSeq = 1;
  private readonly peerLinkStates = new Map<number, PeerLinkState>();
  private connectionEpoch = 0;
  private disposed = false;
  private hasTriggeredDesyncAutoFreeze = false;
  private desyncAutoFreezeEpoch = 0;
  private frozenDesyncBundle: ClientDiagnosticBugBundle<TSlotLabel> | null = null;
  private frozenDesyncBundlePromise: Promise<
    ClientDiagnosticBugBundle<TSlotLabel> | null
  > | null = null;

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
    this.nowFn =
      options.now ??
      (() =>
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now());
    this.scheduleIntervalFn =
      options.scheduleInterval ??
      ((cb, intervalMs) => {
        const id = globalThis.setInterval(cb, intervalMs);
        return () => {
          globalThis.clearInterval(id);
        };
      });
    this.scheduleTimeoutFn = options.scheduleTimeout;
    this.onPeerLinkStateChange = options.onPeerLinkStateChange;
    this.adapter = adapter;
    this.baseOrigin = options.baseOrigin ?? resolveDefaultOrigin();
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.openSocketFn = options.openSocketFn ?? defaultOpenBrowserSocket;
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
    this.autoUploadSnapshots = options.autoUploadSnapshots ?? true;
    this.autoFreezeDesyncBundle = options.autoFreezeDesyncBundle ?? true;
    this.onDesyncBundleFrozen = options.onDesyncBundleFrozen;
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
    this.onPeerInputHint = options.onPeerInputHint;
    this.onPeerDemoted = options.onPeerDemoted;
    this.onCustomPeerFrame = options.onCustomPeerFrame;
    this.onBudgetWarning = options.onBudgetWarning;

    if (typeof options.p2p === 'object' && options.p2p !== null) {
      this.p2pOptions = options.p2p;
      this.p2pEnabled = options.p2p.enabled !== false;
    } else {
      this.p2pOptions = {};
      this.p2pEnabled = options.p2p === true;
    }
    const rawMaxP2p = this.p2pOptions.maxPlayers ?? DEFAULT_RTC_MAX_PLAYERS;
    if (
      this.onBudgetWarning !== undefined &&
      this.p2pEnabled &&
      Number.isFinite(rawMaxP2p) &&
      Math.trunc(rawMaxP2p) > DEFAULT_RTC_MAX_PLAYERS
    ) {
      const requested = Math.trunc(rawMaxP2p);
      this.onBudgetWarning({
        code: 'p2p_full_mesh_limit',
        severity: 'warn',
        message: `Requested full-mesh P2P maxPlayers=${requested} exceeds ${DEFAULT_RTC_MAX_PLAYERS}; clamping to ${DEFAULT_RTC_MAX_PLAYERS}P and falling back to WS relay above ${DEFAULT_RTC_MAX_PLAYERS} players.`,
        measured: requested,
        threshold: DEFAULT_RTC_MAX_PLAYERS,
      });
    }
    this.p2pMaxPlayers = Math.max(
      2,
      Math.min(
        DEFAULT_RTC_MAX_PLAYERS,
        Number.isFinite(rawMaxP2p) ? Math.trunc(rawMaxP2p) : DEFAULT_RTC_MAX_PLAYERS,
      ),
    );
    this.p2pEnableTickGossip = this.p2pOptions.enableTickGossip !== false;

    this.simVersion = adapter.simVersion ?? '0.1.0';
    this.config = adapter.createDefaultConfig();
    this.matchStatus = adapter.activeMatchStatus;
    this.lastReportedMatchStatus = adapter.activeMatchStatus;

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
        isDisposed: () => this.disposed,
        onDrainSingle: (entry) => {
          if (entry.tick > this.lastDrainedRemoteTick) {
            this.lastDrainedRemoteTick = entry.tick;
          }
          const isVerified = entry.tick <= this.highestWsVerifiedTick;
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
            if (this.disposed || this.branchId !== drainBranchId) {
              return;
            }
            const entry = batch[i];
            if (entry === undefined) continue;
            if (entry.tick > this.lastDrainedRemoteTick) {
              this.lastDrainedRemoteTick = entry.tick;
            }
            if (entry.tick <= this.highestWsVerifiedTick) {
              this.onDrainedTickCommands?.(entry.commands);
            }
            if (entry.tick > this.highestWsVerifiedTick) {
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
          if (this.disposed || this.branchId !== drainBranchId) {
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
    if (this.resolveHostClockMode() !== 'rollback' || this.phase !== 'connected') {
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
    return this.p2pEnabled;
  }

  /** Toggle opt-in `2–4P` WebRTC P2P transport at runtime without reconnecting WS. */
  public setP2pEnabled(enabled: boolean): void {
    const next = enabled === true;
    if (this.p2pEnabled === next) {
      return;
    }
    this.p2pEnabled = next;
    this.syncP2pMeshState();
    this.refreshPeerLinkStates();
  }

  /**
   * Return `true` strictly when every other connected player in a `2..maxPlayers` room
   * has an open P2P DataChannel AND zero spectators are present, allowing `0`-quota
   * `RTC_P2P_CUSTOM` frames (e.g. cursors) to bypass the WS relay safely.
   */
  public hasFullP2pCoverage(): boolean {
    if (
      this.disposed ||
      !this.p2pEnabled ||
      !this.isConnected() ||
      this.hydrating ||
      this.slot < 1 ||
      this.role === 'spectator' ||
      this.spectatorCount > 0 ||
      this.p2pMesh === null
    ) {
      return false;
    }
    if (this.getEffectivePlayerCount() > this.p2pMaxPlayers) {
      return false;
    }
    const remoteSlots: number[] = [];
    for (let s = 1; s <= this.adapter.protocol.maxPlayers; s += 1) {
      if (s !== this.slot && hasSlotInMask(this.connectedMask, s)) {
        remoteSlots.push(s);
      }
    }
    return this.p2pMesh.hasFullCoverage(remoteSlots);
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
    if (
      this.disposed ||
      !this.isConnected() ||
      this.slot < 1 ||
      this.role === 'spectator' ||
      this.p2pMesh === null
    ) {
      return false;
    }
    return this.p2pMesh.sendCustomFrame(customOpcode, payload, targetSlot) > 0;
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

  public hasActivePlayerSocket(): boolean {
    return this.getActivePlayerSocket() !== null;
  }

  public hasActiveHostSocket(): boolean {
    return (
      !this.disposed &&
      this.isConnected() &&
      this.socket !== null &&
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
    if (this.disposed) {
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
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }

      const joined = this.adapter.protocol.parseJoinRoomResponse(await joinRes.json());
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

      this.hydrating = true;
      this.preHydrationFrames = [];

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
          if (epoch !== this.connectionEpoch) return;
          this.handleRawSocketMessage(data);
        },
        onClose: (code, reason) => {
          if (epoch !== this.connectionEpoch) return;
          const message = formatDisconnectReason(this.roomId, code, reason);
          if (connectInFlight) {
            closedDuringConnectError = message;
            this.socket = null;
            this.hydrationGate.reject(message);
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
      this.syncP2pMeshState();

      this.drainPreHydrationFrames(epoch);
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }

      this.syncP2pMeshState();
      this.refreshPeerLinkStates();
      this.syncClockPingLoop();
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

  public notifySimFrame(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ): void {
    if (this.disposed) return;

    this.hydrationGate.settle(sessionId);

    if (this.phase !== 'connected' && !this.hydrating) {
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

    this.applyConfirmedFrame(tick, branchId, hashes, matchStatus);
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
    if (this.disposed) return;
    this.hydrationGate.settle(sessionId);
    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    this.applyConfirmedFrame(tick, branchId, hashes, matchStatus);
  }

  private recordConfirmedHash(branchId: number, tick: number, hashes: StateDigest): void {
    const idx = (tick >>> 0) % CONFIRMED_HASH_RING_SIZE;
    this.confirmedHashRing[idx] = {
      branchId: branchId >>> 0,
      tick: tick >>> 0,
      hashes,
    };
  }

  private findConfirmedHash(branchId: number, tick: number): VerifiedHashSample | null {
    const uBranch = branchId >>> 0;
    const uTick = tick >>> 0;
    const ringSample = this.confirmedHashRing[uTick % CONFIRMED_HASH_RING_SIZE];
    if (
      ringSample !== undefined &&
      ringSample !== null &&
      ringSample.branchId === uBranch &&
      ringSample.tick === uTick
    ) {
      return ringSample;
    }
    const latest = this.latestHashes;
    if (latest !== null && latest.branchId === uBranch && latest.tick === uTick) {
      return latest;
    }
    return null;
  }

  private clearConfirmedHashes(): void {
    this.latestHashes = null;
    this.lastConfirmedProcessedTick = -1;
    this.lastConfirmedProcessedBranch = -1;
    this.confirmedHashRing.fill(null);
    this.corroboratingTicks.clear();
  }

  private applyConfirmedFrame(
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ): void {
    const verifiedBranchId = branchId >>> 0;
    if (verifiedBranchId !== this.branchId) {
      return;
    }

    const verifiedTick = tick >>> 0;
    if (this.awaitingMismatchRehydration) {
      return;
    }
    const hasUnverifiedGossipLead =
      this.p2pGossipPendingBlobs.size > 0 ||
      this.highestDispatchedTick > this.highestWsVerifiedTick;
    if (hasUnverifiedGossipLead && verifiedTick > this.highestWsVerifiedTick) {
      if (this.pendingUnverifiedFrames.size >= MAX_UNVERIFIED_GOSSIP_TICKS * 2) {
        const oldestTick = this.pendingUnverifiedFrames.keys().next().value;
        if (oldestTick !== undefined) {
          this.pendingUnverifiedFrames.delete(oldestTick);
        }
      }
      this.pendingUnverifiedFrames.set(verifiedTick, {
        branchId: verifiedBranchId,
        tick: verifiedTick,
        hashes,
        matchStatus,
      });
      return;
    }

    const deferred = this.pendingUnverifiedFrames.get(verifiedTick);
    this.pendingUnverifiedFrames.delete(verifiedTick);
    const resolvedStatus =
      deferred !== undefined &&
      matchStatus === this.adapter.activeMatchStatus &&
      deferred.matchStatus !== this.adapter.activeMatchStatus
        ? deferred.matchStatus
        : matchStatus;

    if (
      verifiedBranchId === this.lastConfirmedProcessedBranch &&
      verifiedTick <= this.lastConfirmedProcessedTick
    ) {
      if (
        verifiedTick === this.lastConfirmedProcessedTick &&
        resolvedStatus !== this.matchStatus &&
        resolvedStatus !== this.adapter.activeMatchStatus
      ) {
        this.matchStatus = resolvedStatus;
        this.syncClockPingLoop();
        if (
          this.socket !== null &&
          this.slot >= 1 &&
          this.role !== 'spectator' &&
          resolvedStatus !== this.lastReportedMatchStatus
        ) {
          this.lastHeartbeatTick = this.appliedTick;
          this.lastReportedMatchStatus = resolvedStatus;
          this.socket.send(
            this.adapter.protocol.encodeClientHeartbeatFrame({
              branchId: this.branchId,
              tick: this.appliedTick,
              matchStatus: resolvedStatus,
              hashes,
            }),
          );
        }
      }
      return;
    }
    this.lastConfirmedProcessedBranch = verifiedBranchId;
    this.lastConfirmedProcessedTick = verifiedTick;

    this.appliedTick = verifiedTick;
    this.pruneSeenPeerHintsThrough(verifiedTick);
    this.latestHashes = {
      branchId: verifiedBranchId,
      tick: verifiedTick,
      hashes,
    };
    this.recordConfirmedHash(verifiedBranchId, verifiedTick, hashes);
    const prevMatchStatus = this.matchStatus;
    this.matchStatus = resolvedStatus;
    if (prevMatchStatus !== resolvedStatus) {
      this.syncClockPingLoop();
    }
    this.onSimFrameApplied?.(this.appliedTick);

    if (this.socket === null || this.slot < 1 || this.role === 'spectator') {
      return;
    }

    const activeStatus = this.adapter.activeMatchStatus;
    const heartbeatInterval = this.getHeartbeatIntervalTicks();
    const snapshotUploadInterval = this.getSnapshotUploadIntervalTicks();

    const statusTransitioned =
      resolvedStatus !== this.lastReportedMatchStatus &&
      resolvedStatus !== activeStatus;
    const dueForPeriodicHeartbeat =
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastHeartbeatTick &&
      (this.appliedTick % heartbeatInterval === 0 ||
        this.appliedTick % snapshotUploadInterval === 0);

    if (statusTransitioned || dueForPeriodicHeartbeat) {
      this.lastHeartbeatTick = this.appliedTick;
      this.lastReportedMatchStatus = resolvedStatus;
      this.socket.send(
        this.adapter.protocol.encodeClientHeartbeatFrame({
          branchId: this.branchId,
          tick: this.appliedTick,
          matchStatus: resolvedStatus,
          hashes,
        }),
      );
    } else if (resolvedStatus === activeStatus) {
      this.lastReportedMatchStatus = activeStatus;
    }

    const dueForPeriodicSnapshot =
      this.autoUploadSnapshots &&
      this.slot === this.uploaderSlot &&
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastUploadedSnapshotTick &&
      this.appliedTick % snapshotUploadInterval === 0;

    if (
      !dueForPeriodicSnapshot &&
      this.slot !== this.uploaderSlot &&
      this.appliedTick > 0 &&
      this.appliedTick % snapshotUploadInterval === 0
    ) {
      void this.sendSnapshotCorroborationHeartbeat(
        this.branchId,
        this.appliedTick,
      );
    }

    if (dueForPeriodicSnapshot || this.deferredSnapshotUploadRequested) {
      if (this.uploadInFlight) {
        this.deferredSnapshotUploadRequested = true;
      } else {
        this.deferredSnapshotUploadRequested = false;
        void this.executeSnapshotUpload(true);
      }
    }
  }

  private flushVerifiedPendingFrames(): void {
    if (this.pendingUnverifiedFrames.size > 0) {
      const dueTicks: number[] = [];
      for (const tick of this.pendingUnverifiedFrames.keys()) {
        if (tick <= this.highestWsVerifiedTick) {
          dueTicks.push(tick);
        }
      }
      dueTicks.sort((a, b) => a - b);
      for (let i = 0; i < dueTicks.length; i += 1) {
        const t = dueTicks[i];
        if (t === undefined) continue;
        const entry = this.pendingUnverifiedFrames.get(t);
        if (entry !== undefined) {
          this.pendingUnverifiedFrames.delete(t);
          this.applyConfirmedFrame(
            entry.tick,
            entry.branchId,
            entry.hashes,
            entry.matchStatus,
          );
        }
      }
    }
    if (
      this.deferredSnapshotUploadRequested &&
      this.highestWsVerifiedTick > 0 &&
      this.highestWsVerifiedTick > this.lastUploadedSnapshotTick &&
      !this.uploadInFlight
    ) {
      this.deferredSnapshotUploadRequested = false;
      void this.executeSnapshotUpload(true);
    }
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
    if (this.p2pMesh !== null && !this.paused) {
      const hintTick = isRollbackLive
        ? targetTick
        : this.resolveOutboundP2pHintTick();
      const hintCmds = isRollbackLive
        ? normalized
        : normalized.map((cmd) => ({ ...cmd, tick: hintTick }));
      this.p2pMesh.recordAndBroadcastLocalInput(hintTick, hintCmds);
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
    if (!this.hasActiveHostSocket() || this.socket === null || !this.lobbyInLobby) {
      return false;
    }
    this.socket.send(
      this.adapter.protocol.encodeClientLobbyConfigFrame({
        branchId: this.branchId,
        seed: input.seed >>> 0,
        config: input.config,
      }),
    );
    return true;
  }

  public sendLobbyStart(): boolean {
    if (!this.hasActiveHostSocket() || this.socket === null || !this.lobbyInLobby) {
      return false;
    }
    this.socket.send(
      this.adapter.protocol.encodeClientLobbyStartFrame(this.branchId),
    );
    return true;
  }

  public sendReturnToLobby(): boolean {
    if (!this.hasActiveHostSocket() || this.socket === null || this.lobbyInLobby) {
      return false;
    }
    this.socket.send(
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
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot !== 1 ||
      this.role !== 'host'
    ) {
      return false;
    }
    this.socket.send(bytes);
    return true;
  }

  public async uploadSnapshotNow(): Promise<boolean> {
    return this.executeSnapshotUpload(false);
  }

  private async executeSnapshotUpload(
    fromPeriodicSchedule: boolean,
  ): Promise<boolean> {
    if (
      this.getActivePlayerSocket() === null ||
      this.uploadInFlight ||
      this.awaitingMismatchRehydration
    ) {
      return false;
    }

    const verifiedAtStart = this.highestWsVerifiedTick;
    let deferredByUnverifiedExport = false;
    this.uploadInFlight = true;
    try {
      const exported = await this.host.exportState();
      const socket = this.getActivePlayerSocket();
      if (
        socket === null ||
        this.awaitingMismatchRehydration ||
        (exported.branchId >>> 0) !== this.branchId
      ) {
        return false;
      }
      const exportedTick = exported.tick >>> 0;
      const hasUnverifiedGossipLead =
        this.p2pGossipPendingBlobs.size > 0 ||
        this.highestDispatchedTick > this.highestWsVerifiedTick;
      if (
        hasUnverifiedGossipLead &&
        (exportedTick === 0 || exportedTick > this.highestWsVerifiedTick)
      ) {
        if (fromPeriodicSchedule) {
          this.deferredSnapshotUploadRequested = true;
          deferredByUnverifiedExport = true;
        }
        return false;
      }

      const snapshotSha256 = sha256Bytes(exported.snapshot);
      const cachedSample = this.findConfirmedHash(
        exported.branchId,
        exported.tick,
      );
      if (cachedSample !== null) {
        cachedSample.snapshotSha256 = snapshotSha256;
      }

      socket.send(
        this.adapter.protocol.encodeClientHeartbeatFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          matchStatus: this.matchStatus,
          hashes: exported.hashes,
          snapshotSha256,
        }),
      );

      socket.send(
        this.adapter.protocol.encodeClientSnapshotUploadFrame({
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
      const canAdvanceBeyondDefer =
        !deferredByUnverifiedExport || this.highestWsVerifiedTick > verifiedAtStart;
      if (
        canAdvanceBeyondDefer &&
        this.deferredSnapshotUploadRequested &&
        this.highestWsVerifiedTick > 0 &&
        this.highestWsVerifiedTick > this.lastUploadedSnapshotTick &&
        !this.awaitingMismatchRehydration &&
        this.getActivePlayerSocket() !== null
      ) {
        this.deferredSnapshotUploadRequested = false;
        void this.executeSnapshotUpload(true);
      }
    }
  }

  private async sendSnapshotCorroborationHeartbeat(
    targetBranchId: number,
    targetTick: number,
  ): Promise<void> {
    if (
      this.getActivePlayerSocket() === null ||
      this.awaitingMismatchRehydration ||
      (targetBranchId >>> 0) !== this.branchId
    ) {
      return;
    }
    const uTick = targetTick >>> 0;
    if (this.corroboratingTicks.has(uTick)) {
      return;
    }
    const existingSample = this.findConfirmedHash(this.branchId, uTick);
    if (existingSample?.snapshotSha256 !== undefined) {
      return;
    }
    this.corroboratingTicks.add(uTick);
    try {
      const exported = await this.host.exportState({ targetTick: uTick });
      const socket = this.getActivePlayerSocket();
      if (
        socket === null ||
        this.awaitingMismatchRehydration ||
        (exported.branchId >>> 0) !== this.branchId ||
        this.branchId !== (targetBranchId >>> 0) ||
        (exported.tick >>> 0) !== uTick
      ) {
        return;
      }
      const hasUnverifiedGossipLead =
        this.p2pGossipPendingBlobs.size > 0 ||
        this.highestDispatchedTick > this.highestWsVerifiedTick;
      if (hasUnverifiedGossipLead && uTick > this.highestWsVerifiedTick) {
        return;
      }
      const snapshotSha256 = sha256Bytes(exported.snapshot);
      const sample = this.findConfirmedHash(this.branchId, uTick);
      if (sample !== null) {
        sample.snapshotSha256 = snapshotSha256;
      }
      socket.send(
        this.adapter.protocol.encodeClientHeartbeatFrame({
          branchId: this.branchId,
          tick: uTick,
          matchStatus: this.matchStatus,
          hashes: exported.hashes,
          snapshotSha256,
        }),
      );
    } catch {
      // Ignore if session was superseded or disposed while historical export was in flight
    } finally {
      this.corroboratingTicks.delete(uTick);
    }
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
    return this.frozenDesyncBundle;
  }

  /**
   * Wait for any in-flight background `desyncAlert` bug-bundle capture to settle and return it.
   */
  public async waitForFrozenDesyncBugBundle(): Promise<
    ClientDiagnosticBugBundle<TSlotLabel> | null
  > {
    if (this.frozenDesyncBundle !== null) {
      return this.frozenDesyncBundle;
    }
    if (this.frozenDesyncBundlePromise !== null) {
      return await this.frozenDesyncBundlePromise;
    }
    return null;
  }

  /** Clear the cached auto-frozen desync bundle and re-arm auto-freeze for future alerts. */
  public clearFrozenDesyncBugBundle(): void {
    this.desyncAutoFreezeEpoch += 1;
    this.hasTriggeredDesyncAutoFreeze = false;
    this.frozenDesyncBundle = null;
    this.frozenDesyncBundlePromise = null;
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
      host: this.host,
      parseRoomBugBundle: (raw) => this.adapter.protocol.parseRoomBugBundle(raw),
      getLiveDiagnostics: () => ({
        slot: this.slot,
        branchId: this.branchId,
        appliedTick: this.appliedTick,
        latestHashes: this.latestHashes,
        desyncAlert: this.desyncAlert,
      }),
    });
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

  private fetchCatchupBundle(
    roomId: string,
    ignoreSnapshots: boolean,
    fromTick?: number,
  ): Promise<RoomCatchupBundle<TConfig, TCmd, TMatchStatus>> {
    return fetchCatchupBundleRequest({
      baseOrigin: this.baseOrigin,
      fetchFn: this.fetchFn,
      decodeCatchupBundle: (bytes) =>
        this.adapter.protocol.decodeCatchupBundle(bytes),
      roomId,
      ignoreSnapshots,
      fromTick,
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
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = bundle.matchStatus;
    this.clearConfirmedHashes();
    this.resetP2pVerificationAndHintState(bundle.currentTick, false);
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
      onClearConfirmedHashes: () => this.clearConfirmedHashes(),
      onClearLatestHashes: () => {
        this.latestHashes = null;
      },
      isEpochCurrent: () => epoch === this.connectionEpoch,
      hasActiveSocket: () => this.socket !== null,
      onSnapshotFallback: () => {
        this.usedSnapshotFallback = true;
      },
      fetchFallbackBundle: () => this.fetchCatchupBundle(roomId, true),
    });

    if (result.status === 'hydrated') {
      this.hydratedSnapshotTick = result.hydratedSnapshotTick;
      this.appliedTick = result.appliedTick;
      this.highestDispatchedTick = result.appliedTick;
      this.highestWsVerifiedTick = result.appliedTick;
      this.lastDrainedRemoteTick = result.appliedTick;
      this.p2pMesh?.flushWindows(this.branchId);
      if (result.pausedPendingCommands !== null) {
        this.onAuthoritativePausedCommands?.(
          result.pausedPendingCommands,
          this.appliedTick,
        );
      }
    }
  }

  private drainPreHydrationFrames(epoch: number): void {
    const queued = this.preHydrationFrames;
    this.preHydrationFrames = [];
    for (let i = 0; i < queued.length; i++) {
      if (epoch !== this.connectionEpoch) {
        return;
      }
      if (this.hydrating) {
        const remaining: Uint8Array[] = [];
        for (let j = i; j < queued.length; j++) {
          const tail = queued[j];
          if (tail !== undefined) {
            remaining.push(tail);
          }
        }
        if (remaining.length > 0) {
          this.preHydrationFrames =
            this.preHydrationFrames.length > 0
              ? [...remaining, ...this.preHydrationFrames]
              : remaining;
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
            this.resetP2pVerificationAndHintState(0, false);
            this.p2pMesh?.flushWindows(frame.branchId);
            this.onSessionConfig?.(frame.seed, frame.config);
            this.initHostSession(frame.seed, frame.config, frame.paused);
            if (frame.branchId > 0) {
              this.host.pushRemoteBranch(frame.branchId, 0, frame.paused);
            }
          } else {
            this.host.setPaused(frame.paused);
          }
        }
        this.syncP2pMeshState();
        this.refreshPeerLinkStates();
        this.syncClockPingLoop();
        this.emitState();
        return;
      }

      case 'tick': {
        if (frame.branchId !== this.branchId || this.awaitingMismatchRehydration) {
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

        const pendingGossip = this.p2pGossipPendingBlobs.get(frame.tick);
        if (pendingGossip !== undefined) {
          this.p2pGossipPendingBlobs.delete(frame.tick);
          const canonicalBlob = this.encodeTickCommandsBlob(frame.commands);
          if (!byteArraysEqual(canonicalBlob, pendingGossip.blob)) {
            if (this.resolveHostClockMode() === 'rollback') {
              const badSender = pendingGossip.senderSlot;
              for (const [gTick, gEntry] of this.p2pGossipPendingBlobs.entries()) {
                if (gEntry.senderSlot === badSender) {
                  this.p2pGossipPendingBlobs.delete(gTick);
                }
              }
              this.demoteAbusiveP2pPeerToRelay(badSender);
              this.reportError(
                `P2P tick gossip mismatch at tick ${frame.tick} from slot ${badSender}; demoting peer to relay`,
              );
            } else {
              this.p2pEnabled = false;
              this.teardownP2pMesh(true);
              this.jitterBuffer.clear();
              this.p2pGossipPendingBlobs.clear();
              this.pendingUnverifiedFrames.clear();
              this.deferredSnapshotUploadRequested = false;
              this.awaitingMismatchRehydration = true;
              this.seenPeerHints.clear();
              this.p2pInputBuckets.clear();
              this.refreshPeerLinkStates();
              this.reportError(
                `P2P tick gossip mismatch at tick ${frame.tick}; re-hydrating canonical state`,
              );
              this.triggerCanonicalRehydration();
              return;
            }
          } else {
            if (frame.tick > this.highestWsVerifiedTick) {
              this.highestWsVerifiedTick = frame.tick;
            }
            if (this.resolveHostClockMode() === 'rollback') {
              if (frame.tick > this.highestDispatchedTick) {
                this.highestDispatchedTick = frame.tick;
                this.dispatchAuthoritativeTick(frame.tick, frame.commands);
              }
              this.flushVerifiedPendingFrames();
            } else {
              if (frame.tick <= this.lastDrainedRemoteTick) {
                this.onDrainedTickCommands?.(frame.commands);
                this.host.pushRemoteTick(this.branchId, frame.tick, frame.commands, {
                  confirmed: true,
                });
              }
              this.flushVerifiedPendingFrames();
            }
            if (this.p2pMesh !== null && this.p2pEnableTickGossip) {
              this.p2pMesh.recordAndGossipAuthoritativeTick(
                frame.tick,
                frame.commands,
              );
            }
            return;
          }
        }

        if (frame.tick > this.highestWsVerifiedTick) {
          this.highestWsVerifiedTick = frame.tick;
        }
        if (frame.tick <= this.highestDispatchedTick) {
          this.flushVerifiedPendingFrames();
          return;
        }
        this.highestDispatchedTick = frame.tick;
        this.dispatchAuthoritativeTick(frame.tick, frame.commands);
        this.flushVerifiedPendingFrames();
        if (this.p2pMesh !== null && this.p2pEnableTickGossip) {
          this.p2pMesh.recordAndGossipAuthoritativeTick(frame.tick, frame.commands);
        }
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
        this.syncP2pMeshState();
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
        this.triggerDesyncAutoFreeze(frame);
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
        if (
          socket === null ||
          this.awaitingMismatchRehydration ||
          frame.branchId !== this.branchId ||
          ((this.p2pGossipPendingBlobs.size > 0 ||
            this.highestDispatchedTick > this.highestWsVerifiedTick) &&
            frame.tick > this.highestWsVerifiedTick)
        ) {
          return;
        }
        const sample = this.findConfirmedHash(frame.branchId, frame.tick);
        if (sample === null) {
          return;
        }
        if (
          this.resolveHostClockMode() !== 'rollback' &&
          this.appliedTick < frame.tick
        ) {
          return;
        }
        this.lastHeartbeatTick = sample.tick;
        this.lastReportedMatchStatus = this.matchStatus;
        socket.send(
          this.adapter.protocol.encodeClientHeartbeatFrame({
            branchId: sample.branchId,
            tick: sample.tick,
            matchStatus: this.matchStatus,
            hashes: sample.hashes,
            ...(sample.snapshotSha256 !== undefined
              ? { snapshotSha256: sample.snapshotSha256 }
              : {}),
          }),
        );
        if (sample.snapshotSha256 === undefined) {
          void this.sendSnapshotCorroborationHeartbeat(
            sample.branchId,
            sample.tick,
          );
        }
        return;
      }

      case 'playerDirectory': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.roomPlayerCount = frame.playerCount;
        this.spectatorCount = frame.spectatorCount;
        this.players = [...frame.players];
        this.syncP2pMeshState();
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
        this.resetP2pVerificationAndHintState(0, false);
        this.p2pMesh?.flushWindows(this.branchId);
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
        if (
          frame.branchId !== this.branchId ||
          this.p2pDemotedPeers.has(frame.fromSlot)
        ) {
          return;
        }
        this.p2pMesh?.handleSignal(frame);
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
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = activeStatus;
    this.clearConfirmedHashes();
    this.resetP2pVerificationAndHintState(0, true);
    this.p2pMesh?.flushWindows(frame.branchId);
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
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = activeStatus;
    this.clearConfirmedHashes();
    this.resetP2pVerificationAndHintState(targetTick, false);
    this.p2pMesh?.flushWindows(nextBranchId);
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
      this.host.pushRemoteBranch(nextBranchId, targetTick, paused);
      this.appliedTick = targetTick;
      this.syncClockPingLoop();
      this.emitState();
      return;
    }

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
          this.drainPreHydrationFrames(epoch);
          if (epoch !== this.connectionEpoch) return;
          this.syncP2pMeshState();
          this.refreshPeerLinkStates();
          this.syncClockPingLoop();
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

  private triggerDesyncAutoFreeze(
    alert: ServerDesyncAlertPayload<TSlotLabel>,
  ): void {
    if (
      !this.autoFreezeDesyncBundle ||
      this.hasTriggeredDesyncAutoFreeze ||
      this.roomId === null
    ) {
      return;
    }
    this.hasTriggeredDesyncAutoFreeze = true;
    const captureEpoch = ++this.desyncAutoFreezeEpoch;

    const capturedRoomId = this.roomId;
    const capturedSlot = this.slot;
    const matchedSample =
      this.findConfirmedHash(alert.branchId, alert.tick) ??
      (this.latestHashes !== null && this.latestHashes.branchId === this.branchId
        ? this.latestHashes
        : null);
    const capturedBranchId =
      matchedSample !== null ? matchedSample.branchId : this.branchId;
    const capturedTick =
      matchedSample !== null ? matchedSample.tick : this.appliedTick;
    const capturedHashes =
      matchedSample !== null ? cloneStateDigest(matchedSample.hashes) : null;

    const capturePromise = captureFrozenDesyncBugBundle({
      roomId: capturedRoomId,
      baseOrigin: this.baseOrigin,
      fetchFn: this.fetchFn,
      parseRoomBugBundle: (raw) => this.adapter.protocol.parseRoomBugBundle(raw),
      capturedSlot,
      capturedTick,
      capturedBranchId,
      capturedHashes,
      desyncAlert: alert,
    })
      .then((bundle) => {
        if (
          captureEpoch === this.desyncAutoFreezeEpoch &&
          this.hasTriggeredDesyncAutoFreeze &&
          this.frozenDesyncBundle === null
        ) {
          this.frozenDesyncBundle = bundle;
          if (!this.disposed) {
            this.onDesyncBundleFrozen?.(bundle);
          }
          return bundle;
        }
        return null;
      })
      .catch(() => null);

    this.frozenDesyncBundlePromise = capturePromise;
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
    this.stopClockPingLoop();
    this.teardownP2pMesh(options.closeSocketReason !== undefined);
    this.lastWarnedP2pRoomKey = null;
    this.resetP2pVerificationAndHintState(0, true);
    this.roomPlayerCount = 0;
    this.rollbackClock.reset();
    this.peerLinkStates.clear();
    this.jitterBuffer.clear();
    this.hydrating = false;
    this.preHydrationFrames = [];
    this.clearConfirmedHashes();
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.hydrationGate.cancel(options.gateRejectMessage);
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
    this.lobbyInLobby = false;
    this.lobbyReadyMask = 0;
    this.lobbyCountdownMs = 0;
    this.lobbyCountdownSyncedAtMs = 0;
    this.onClearOverlays?.('all');
  }

  private disconnectInternal(emit: boolean): void {
    this.connectionEpoch++;
    this.clearActiveSessionState({
      closeSocketReason: 'Client left room',
      gateRejectMessage: `${this.adapter.clientName ?? 'LockstepClient'} disconnected during hydration`,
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

  private shouldSendClockPing(): boolean {
    return (
      !this.disposed &&
      this.resolveHostClockMode() === 'rollback' &&
      this.phase === 'connected' &&
      !this.hydrating &&
      this.socket !== null &&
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
    if (this.socket === null || !this.shouldSendClockPing()) {
      return;
    }
    const seq = this.nextClockPingSeq;
    this.nextClockPingSeq = ((this.nextClockPingSeq + 1) >>> 0) || 1;
    const clientSendMs = Math.trunc(this.nowFn()) >>> 0;
    this.socket.send(
      this.adapter.protocol.encodeClientClockPingFrame({
        branchId: this.branchId,
        seq,
        clientSendMs,
      }),
    );
  }

  private refreshPeerLinkStates(): void {
    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    if (this.connectedMask === 0 && this.peerLinkStates.size === 0) {
      // Wait for initial WS_S2C_WELCOME / WS_S2C_PEER_ROSTER roster mask before emitting peer states.
      return;
    }
    const slots = new Set<number>();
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
    const localHasP2p = this.p2pMesh?.hasAnyOpenPeer() === true;
    for (const slot of slots) {
      const connected = hasSlotInMask(this.connectedMask, slot);
      const isLocal = slot === this.slot;
      const ticksBehind = isLocal ? localTicksBehind : 0;
      const status: PeerLinkStatus = isLocal
        ? this.rollbackClock.classifyPeerLink(connected, ticksBehind)
        : connected
          ? 'nominal'
          : 'disconnected';
      const peerMetrics = !isLocal ? (this.p2pMesh?.getPeerMetrics(slot) ?? null) : null;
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

    if (changed.length > 0 && this.onPeerLinkStateChange !== undefined && !this.disposed) {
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

  private syncP2pMeshState(): void {
    const effectivePlayers = this.getEffectivePlayerCount();
    const eligible =
      !this.disposed &&
      this.p2pEnabled &&
      this.phase === 'connected' &&
      !this.hydrating &&
      this.socket !== null &&
      this.slot >= 1 &&
      this.role !== 'spectator' &&
      effectivePlayers <= this.p2pMaxPlayers;

    if (effectivePlayers <= this.p2pMaxPlayers) {
      this.lastWarnedP2pRoomKey = null;
    } else if (
      this.onBudgetWarning !== undefined &&
      !this.disposed &&
      this.p2pEnabled &&
      this.phase === 'connected' &&
      !this.hydrating &&
      this.role !== 'spectator'
    ) {
      const warnKey = `${this.roomId ?? ''}:${effectivePlayers}`;
      if (this.lastWarnedP2pRoomKey !== warnKey) {
        this.lastWarnedP2pRoomKey = warnKey;
        this.onBudgetWarning({
          code: 'p2p_full_mesh_limit',
          severity: 'warn',
          message: `Room has ${effectivePlayers} players (> ${this.p2pMaxPlayers} full-mesh P2P limit); auto-clamping to WS relay.`,
          measured: effectivePlayers,
          threshold: this.p2pMaxPlayers,
          tick: this.appliedTick,
        });
      }
    }

    if (!eligible) {
      if (this.p2pMesh !== null) {
        this.teardownP2pMesh(this.socket !== null);
        this.refreshPeerLinkStates();
      }
      return;
    }

    if (this.p2pMesh === null) {
      this.p2pMesh = new RtcPeerMesh<TConfig, TCmd>({
        localSlot: this.slot,
        branchId: this.branchId,
        maxPlayers: this.p2pMaxPlayers,
        ...(this.p2pOptions.redundancyK !== undefined
          ? { redundancyK: this.p2pOptions.redundancyK }
          : {}),
        ...(this.p2pOptions.iceServers !== undefined
          ? { iceServers: this.p2pOptions.iceServers }
          : {}),
        ...(this.p2pOptions.resolveIceServers !== undefined
          ? { resolveIceServers: this.p2pOptions.resolveIceServers }
          : {}),
        ...(this.p2pOptions.connectTimeoutMs !== undefined
          ? { connectTimeoutMs: this.p2pOptions.connectTimeoutMs }
          : {}),
        ...(this.p2pOptions.pingIntervalMs !== undefined
          ? { pingIntervalMs: this.p2pOptions.pingIntervalMs }
          : {}),
        ...(this.p2pOptions.dataChannelLabel !== undefined
          ? { dataChannelLabel: this.p2pOptions.dataChannelLabel }
          : {}),
        ...(this.p2pOptions.createPeerConnection !== undefined
          ? { createPeerConnection: this.p2pOptions.createPeerConnection }
          : {}),
        ...((this.p2pOptions.scheduleTimeout ?? this.scheduleTimeoutFn) !== undefined
          ? {
              scheduleTimeout:
                this.p2pOptions.scheduleTimeout ?? this.scheduleTimeoutFn,
            }
          : {}),
        protocol: this.adapter.protocol,
        getConfig: () => this.config,
        sendSignal: (toSlot, signalKind, payload) => {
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
        now: this.nowFn,
        scheduleInterval: this.scheduleIntervalFn,
        onPeerTransportChange: () => {
          this.refreshPeerLinkStates();
        },
        onPeerMetricsUpdated: () => {
          this.refreshPeerLinkStates();
        },
        onInputBundle: (senderSlot, entries) => {
          this.handleP2pInputBundle(senderSlot, entries);
        },
        onTickBundle: (senderSlot, entries) => {
          this.handleP2pTickBundle(senderSlot, entries);
        },
        onCustomFrame: (senderSlot, customOpcode, payload) => {
          if (!this.disposed) {
            this.onCustomPeerFrame?.(senderSlot, customOpcode, payload, this.getState());
          }
        },
      });
    }

    this.p2pMesh.syncPeers(this.getP2pEligibleConnectedMask());
  }

  private getP2pEligibleConnectedMask(): number {
    if (this.p2pDemotedPeers.size === 0) {
      return this.connectedMask;
    }
    let mask = this.connectedMask;
    for (const slot of this.p2pDemotedPeers) {
      if (slot >= 1 && slot <= 31) {
        mask &= ~(1 << (slot - 1));
      }
    }
    return mask;
  }

  private resetP2pVerificationAndHintState(
    verifiedTick: number,
    resetDemotedPeers: boolean,
  ): void {
    const cleanTick = verifiedTick >>> 0;
    this.highestWsVerifiedTick = cleanTick;
    this.highestDispatchedTick = cleanTick;
    this.lastDrainedRemoteTick = cleanTick;
    this.p2pGossipPendingBlobs.clear();
    this.pendingUnverifiedFrames.clear();
    this.deferredSnapshotUploadRequested = false;
    this.awaitingMismatchRehydration = false;
    this.seenPeerHints.clear();
    this.p2pInputBuckets.clear();
    if (resetDemotedPeers) {
      this.p2pDemotedPeers.clear();
    }
  }

  private teardownP2pMesh(sendBye: boolean): void {
    if (this.p2pMesh !== null) {
      const mesh = this.p2pMesh;
      this.p2pMesh = null;
      mesh.dispose(sendBye);
    }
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
        Math.max(this.appliedTick, this.lastDrainedRemoteTick),
        this.paused,
      );
    }
  }

  private encodeTickCommandsBlob(commands: readonly TCmd[]): Uint8Array {
    if (commands.length === 0) {
      return EMPTY_TICK_COMMANDS_BLOB;
    }
    return this.adapter.protocol.encodeTickCommands(commands, this.config);
  }

  private resolveMaxPeerHintLeadTicks(): number {
    if (this.resolveHostClockMode() === 'rollback') {
      const configuredWindow = this.rollbackConfig?.maxRollbackFrames ?? 16;
      const cleanWindow = Number.isFinite(configuredWindow)
        ? Math.max(1, Math.trunc(configuredWindow))
        : 16;
      return Math.min(
        MAX_TRACKED_PEER_HINTS_PER_SLOT,
        Math.max(DEFAULT_MAX_PEER_HINT_LEAD_TICKS, cleanWindow + 16),
      );
    }
    return DEFAULT_MAX_PEER_HINT_LEAD_TICKS;
  }

  private computePeerBundleTokenCost(
    entries: readonly { readonly commands: readonly TCmd[] }[],
  ): number {
    let totalCommands = 0;
    for (let i = 0; i < entries.length; i += 1) {
      totalCommands += entries[i]?.commands.length ?? 0;
    }
    return (
      Math.max(1, Math.ceil(entries.length / DEFAULT_RTC_REDUNDANCY_K)) +
      Math.floor(totalCommands / 16)
    );
  }

  private consumePeerInputToken(senderSlot: number, cost = 1): boolean {
    const cleanCost = Math.max(1, cost);
    const nowMs = this.nowFn();
    let bucket = this.p2pInputBuckets.get(senderSlot);
    if (bucket === undefined) {
      if (cleanCost > P2P_INPUT_BUCKET_CAPACITY) {
        return false;
      }
      bucket = {
        tokens: P2P_INPUT_BUCKET_CAPACITY - cleanCost,
        lastRefillMs: nowMs,
      };
      this.p2pInputBuckets.set(senderSlot, bucket);
      return true;
    }
    const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
    if (elapsedMs > 0) {
      bucket.tokens = Math.min(
        P2P_INPUT_BUCKET_CAPACITY,
        bucket.tokens + elapsedMs * P2P_INPUT_BUCKET_REFILL_PER_MS,
      );
      bucket.lastRefillMs = nowMs;
    }
    if (bucket.tokens < cleanCost) {
      return false;
    }
    bucket.tokens -= cleanCost;
    return true;
  }

  private demoteAbusiveP2pPeerToRelay(senderSlot: number): void {
    this.p2pDemotedPeers.add(senderSlot);
    this.seenPeerHints.delete(senderSlot);
    this.p2pInputBuckets.delete(senderSlot);
    if (this.resolveHostClockMode() === 'rollback' && this.rollbackHost !== null) {
      this.rollbackHost.clearPeerInputHints?.(this.branchId, senderSlot);
    }
    this.onPeerDemoted?.(senderSlot);
    const sock = this.getActivePlayerSocket();
    if (sock !== null) {
      sock.send(
        this.adapter.protocol.encodeClientRtcSignalFrame({
          branchId: this.branchId,
          toSlot: senderSlot,
          signalKind: 'bye',
          payload: EMPTY_TICK_COMMANDS_BLOB.subarray(0, 0),
        }),
      );
    }
    this.syncP2pMeshState();
    this.refreshPeerLinkStates();
  }

  private handleP2pInputBundle(
    senderSlot: number,
    entries: readonly RtcInputBundleEntry<TCmd>[],
  ): void {
    if (
      this.disposed ||
      this.phase !== 'connected' ||
      this.hydrating ||
      senderSlot < 1 ||
      senderSlot === this.slot ||
      this.p2pDemotedPeers.has(senderSlot) ||
      entries.length === 0
    ) {
      return;
    }

    if (
      !this.consumePeerInputToken(
        senderSlot,
        this.computePeerBundleTokenCost(entries),
      )
    ) {
      this.demoteAbusiveP2pPeerToRelay(senderSlot);
      return;
    }

    if (this.lobbyInLobby || this.paused) {
      return;
    }

    let slotMap = this.seenPeerHints.get(senderSlot);
    if (slotMap === undefined) {
      slotMap = new Map<number, TrackedPeerHintRevision>();
      this.seenPeerHints.set(senderSlot, slotMap);
    }

    const maxHintLeadTicks = this.resolveMaxPeerHintLeadTicks();
    const freshEntries: RtcInputBundleEntry<TCmd>[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const uTick = entry.tick >>> 0;
      if (uTick <= this.appliedTick || uTick - this.appliedTick > maxHintLeadTicks) {
        continue;
      }

      const filtered = entry.commands.filter(
        (cmd) => (cmd.playerId >>> 0) === senderSlot,
      );
      const entryBlob = this.encodeTickCommandsBlob(filtered);
      const tracked = slotMap.get(uTick);
      if (tracked !== undefined) {
        if (byteArraysEqual(tracked.blob, entryBlob)) {
          continue;
        }
        if (tracked.revisions >= MAX_PEER_HINT_REVISIONS_PER_TICK) {
          continue;
        }
        slotMap.set(uTick, {
          blob: entryBlob,
          revisions: tracked.revisions + 1,
        });
      } else {
        if (slotMap.size >= MAX_TRACKED_PEER_HINTS_PER_SLOT) {
          const oldestKey = slotMap.keys().next().value;
          if (oldestKey !== undefined) {
            slotMap.delete(oldestKey);
          }
        }
        slotMap.set(uTick, {
          blob: entryBlob,
          revisions: 1,
        });
      }
      freshEntries.push({ tick: uTick, commands: filtered });
      this.onPeerInputHint?.(senderSlot, uTick, filtered);
    }

    if (
      freshEntries.length > 0 &&
      this.resolveHostClockMode() === 'rollback' &&
      this.rollbackHost !== null
    ) {
      this.rollbackHost.pushPeerInputHints?.(this.branchId, senderSlot, freshEntries);
    }
  }

  private getHighestPendingGossipTick(): number {
    let highest = 0;
    for (const tick of this.p2pGossipPendingBlobs.keys()) {
      if (tick > highest) {
        highest = tick;
      }
    }
    return highest;
  }

  private handleP2pTickBundle(
    senderSlot: number,
    entries: readonly RtcTickBundleEntry<TCmd>[],
  ): void {
    if (
      this.disposed ||
      !this.p2pEnableTickGossip ||
      this.phase !== 'connected' ||
      this.hydrating ||
      this.lobbyInLobby ||
      this.paused ||
      senderSlot < 1 ||
      senderSlot === this.slot ||
      this.p2pDemotedPeers.has(senderSlot) ||
      entries.length === 0
    ) {
      return;
    }

    if (
      !this.consumePeerInputToken(
        senderSlot,
        this.computePeerBundleTokenCost(entries),
      )
    ) {
      this.demoteAbusiveP2pPeerToRelay(senderSlot);
      return;
    }

    const isRollback = this.resolveHostClockMode() === 'rollback';
    let gossipFrontier = isRollback
      ? Math.max(this.highestWsVerifiedTick, this.getHighestPendingGossipTick())
      : this.highestDispatchedTick;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const uTick = entry.tick >>> 0;
      if (uTick <= gossipFrontier) {
        continue;
      }
      // Never skip over unreceived intermediate ticks on speculative P2P gossip.
      if (uTick !== ((gossipFrontier + 1) >>> 0)) {
        break;
      }
      // Never evict unverified ticks: cap P2P tick-tail lead so every gossip-tracked tick
      // remains retained until canonical WS verifies its exact encoded commandsBlob bytes.
      if (this.p2pGossipPendingBlobs.size >= MAX_UNVERIFIED_GOSSIP_TICKS) {
        break;
      }
      const encodedBlob = this.encodeTickCommandsBlob(entry.commands);
      this.p2pGossipPendingBlobs.set(uTick, {
        blob: encodedBlob,
        senderSlot,
      });
      gossipFrontier = uTick;

      if (isRollback) {
        if (
          this.rollbackHost?.pushPeerInputHints !== undefined &&
          hasSlotInMask(this.connectedMask, senderSlot)
        ) {
          const senderCmds = entry.commands.filter(
            (cmd) => (cmd.playerId >>> 0) === senderSlot,
          );
          if (senderCmds.length > 0) {
            this.rollbackHost.pushPeerInputHints(this.branchId, senderSlot, [
              { tick: uTick, commands: senderCmds },
            ]);
          }
        }
      } else {
        this.highestDispatchedTick = uTick;
        this.dispatchAuthoritativeTick(uTick, entry.commands);
      }
    }
  }

  private pruneSeenPeerHintsThrough(tickInclusive: number): void {
    if (this.seenPeerHints.size === 0) return;
    for (const slotMap of this.seenPeerHints.values()) {
      for (const tick of slotMap.keys()) {
        if (tick <= tickInclusive) {
          slotMap.delete(tick);
        }
      }
    }
  }

  private triggerCanonicalRehydration(): void {
    const activeRoom = this.roomId;
    const epoch = this.connectionEpoch;
    if (activeRoom === null || this.hydrating) {
      return;
    }
    this.hydrating = true;
    this.preHydrationFrames = [];
    void this.fetchCatchupBundle(activeRoom, false)
      .then(async (bundle) => {
        if (epoch !== this.connectionEpoch) return;
        await this.hydrateWorkerFromBundle(activeRoom, bundle, epoch);
        if (epoch !== this.connectionEpoch) return;
        this.hydrating = false;
        this.drainPreHydrationFrames(epoch);
        if (epoch !== this.connectionEpoch) return;
        this.syncP2pMeshState();
        this.refreshPeerLinkStates();
        this.syncClockPingLoop();
        this.emitState();
      })
      .catch((err: unknown) => {
        if (epoch !== this.connectionEpoch) return;
        const msg = err instanceof Error ? err.message : String(err);
        const fullMessage = `Canonical re-hydration failed: ${msg}`;
        this.connectionEpoch++;
        this.clearActiveSessionState({
          closeSocketReason: 'Canonical re-hydration failed',
          gateRejectMessage: fullMessage,
        });
        this.phase = 'error';
        this.reportError(fullMessage);
      });
  }

  private emitState(): void {
    if (!this.disposed) {
      this.onStateChange?.(this.getState());
    }
  }
}
