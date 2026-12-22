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
  CatchupTickEntry,
  DefaultDigestSlotLabel,
  DigestSubsystemName,
  LockstepProtocolCodec,
  RewindProposalReason,
  RoomBugBundle,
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
  RollbackConfig,
  RollbackNetMetrics,
  RollbackTelemetry,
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
import { TickJitterBuffer } from './jitterBuffer.ts';
import { RollbackClockController } from './rollbackClock.ts';
import { TabTokenLease } from './tabTokenLease.ts';
import type { CreateTabChannelFn } from './tabTokenLease.ts';

export const DEFAULT_CLOCK_PING_INTERVAL_MS = 500 as const;
export const MIN_CLOCK_PING_INTERVAL_MS = 250 as const;
const CONFIRMED_HASH_RING_SIZE = 64 as const;

export type LockstepSyncMode = 'lockstep' | 'rollback';

export interface LockstepSimTelemetryView {
  readonly sessionId: number;
  readonly tick: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly branchId: number;
  readonly paused: boolean;
  readonly clockMode: ClockMode;
  readonly confirmedTick?: number;
  readonly rollback?: RollbackTelemetry;
}

export interface LockstepSimExportView<TCmd extends BaseSimCommand> {
  readonly sessionId: number;
  readonly requestId: number;
  readonly tick: number;
  readonly branchId: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly hashes: StateDigest;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly TCmd[];
}

/**
 * Structural subset of `WorkerHost` used by `LockstepClient`, keeping `/net`
 * free of DOM/WebWorker global dependencies so both browser builds and `workerd`
 * multi-client test suites run the exact same production `LockstepClient`.
 */
export interface LockstepSimHost<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  init(
    seed: number,
    config: TConfig,
    options?: { readonly clockMode?: 'local' | 'remote'; readonly paused?: boolean },
  ): number;
  initFromSnapshot(
    seed: number,
    config: TConfig,
    options: {
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly CatchupTickEntry<TCmd>[];
      readonly clockMode?: 'local' | 'remote';
      readonly paused?: boolean;
      readonly transferSnapshot?: boolean;
    },
  ): number;
  setPaused(paused: boolean): void;
  pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly TCmd[],
  ): void;
  pushRemoteCatchup(branchId: number, ticks: readonly CatchupTickEntry<TCmd>[]): void;
  pushRemoteBranch(branchId: number, targetTick: number, pause?: boolean): void;
  exportState(options?: {
    readonly includeCommands?: boolean;
  }): Promise<LockstepSimExportView<TCmd>>;
  getTelemetry(): LockstepSimTelemetryView | null;
}

/**
 * Additive rollback-capable simulation host sub-interface satisfied by `WorkerHost`
 * and `DirectSimHost`. Existing lockstep-only `LockstepSimHost` mocks remain unchanged.
 */
export interface RollbackSimHost<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> extends Omit<LockstepSimHost<TConfig, TCmd>, 'init' | 'initFromSnapshot'> {
  init(
    seed: number,
    config: TConfig,
    options?: {
      readonly clockMode?: ClockMode;
      readonly paused?: boolean;
      readonly rollback?: RollbackConfig;
    },
  ): number;
  initFromSnapshot(
    seed: number,
    config: TConfig,
    options: {
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly CatchupTickEntry<TCmd>[];
      readonly clockMode?: ClockMode;
      readonly paused?: boolean;
      readonly transferSnapshot?: boolean;
      readonly rollback?: RollbackConfig;
    },
  ): number;
  enqueue(command: TCmd, branchId?: number): void;
  enqueueBatch(commands: readonly TCmd[], branchId?: number): void;
  setClockDilation(rateMultiplier: number): void;
  setInputDelay(inputDelayTicks: number): void;
}

function isRollbackSimHost<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
>(
  host: LockstepSimHost<TConfig, TCmd> | RollbackSimHost<TConfig, TCmd>,
): host is RollbackSimHost<TConfig, TCmd> {
  return (
    'enqueue' in host &&
    'enqueueBatch' in host &&
    'setClockDilation' in host &&
    'setInputDelay' in host &&
    typeof host.enqueue === 'function' &&
    typeof host.enqueueBatch === 'function' &&
    typeof host.setClockDilation === 'function' &&
    typeof host.setInputDelay === 'function'
  );
}

export type RoomConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export interface LockstepLobbyState {
  readonly inLobby: boolean;
  readonly readyMask: number;
  readonly countdownMs: number;
  readonly countdownSyncedAtMs: number;
}

export interface LockstepClientState<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  readonly phase: RoomConnectionPhase;
  readonly roomId: string | null;
  readonly slot: number;
  readonly role: RoomRole | null;
  readonly playerUid: string | null;
  readonly connectedPlayerCount: number;
  readonly connectedMask: number;
  readonly uploaderSlot: number;
  readonly seed: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly serverTick: number;
  readonly appliedTick: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: TMatchStatus;
  readonly spectatorCount: number;
  readonly players: readonly RoomPlayerProfile[];
  readonly usedSnapshotFallback: boolean;
  readonly hydratedSnapshotTick: number | null;
  readonly latestSafeSpots: readonly RoomSafeSpotRecord[];
  readonly rewindProposal: ServerRewindProposalPayload | null;
  readonly desyncAlert: ServerDesyncAlertPayload<TSlotLabel> | null;
  readonly lobby: LockstepLobbyState;
  readonly lastError: string | null;
}

export interface ClientDiagnosticBugBundle<
  TSlotLabel extends string = DefaultDigestSlotLabel,
> {
  readonly exportedAtIso: string;
  readonly clientSlot: number;
  readonly clientTick: number;
  readonly clientBranchId: number;
  readonly clientHashes: StateDigest | null;
  readonly desyncSubsystem: DigestSubsystemName<TSlotLabel> | null;
  readonly serverBundle: RoomBugBundle<TSlotLabel>;
}

export interface ExportedLockstepReplay {
  readonly bytes: Uint8Array;
  readonly seed: number;
  readonly tick: number;
  readonly branchId: number;
  readonly usedCatchupHistory: boolean;
}

export type LockstepOverlayClearScope = 'pending_only' | 'hydration' | 'all';

export interface LockstepClientAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomS2C = never,
> {
  readonly protocol: LockstepProtocolCodec<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    unknown,
    TCustomS2C
  >;
  readonly activeMatchStatus: TMatchStatus;
  readonly clientName?: string;
  readonly simVersion?: string;
  readonly defaultTickHz?: number;
  readonly tabChannelName?: string;
  readonly tabMessagePrefix?: string;
  readonly replayCodec?: ReplayCodec<TConfig, TCmd>;
  createDefaultConfig(): TConfig;
  exportReplayFromLocalState?(exported: LockstepSimExportView<TCmd>): Uint8Array;
}

export interface LockstepClientOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomS2C = never,
> {
  readonly baseOrigin?: string | undefined;
  readonly fetchFn?: RoomFetchFn | undefined;
  readonly openSocketFn?: OpenRoomSocketFn | undefined;
  readonly jitterBufferTicks?: number | undefined;
  readonly tickHz?: number | undefined;
  readonly heartbeatIntervalTicks?: number | undefined;
  readonly snapshotUploadIntervalTicks?: number | undefined;
  readonly autoUploadSnapshots?: boolean | undefined;
  /** Opt-in sync mode (`'lockstep'` default; `'rollback'` requires a `RollbackSimHost`). */
  readonly syncMode?: LockstepSyncMode | undefined;
  /** Rollback tuning forwarded when `syncMode === 'rollback'`. */
  readonly rollback?: RollbackConfig | undefined;
  /** Interval in ms between gated `CLOCK_PING` probes in rollback mode (`>= 250`, defaults to `500`). */
  readonly clockPingIntervalMs?: number | undefined;
  /** Enable conservative auto-delay with hysteresis in rollback mode (defaults to `false`). */
  readonly autoInputDelay?: boolean | undefined;
  /** Monotonic millisecond clock override for deterministic tests. */
  readonly now?: (() => number) | undefined;
  /** Interval timer scheduler override for deterministic tests. */
  readonly scheduleInterval?: ((cb: () => void, intervalMs: number) => () => void) | undefined;
  /** Fires whenever a peer's link status (`nominal`/`degraded`/`stalled`/`disconnected`) changes. */
  readonly onPeerLinkStateChange?:
    | ((peer: PeerLinkState, allPeers: readonly PeerLinkState[]) => void)
    | undefined;
  readonly readStoredToken?: ((roomId: string) => string | null) | undefined;
  readonly writeStoredToken?: ((roomId: string, token: string) => void) | undefined;
  readonly createTabChannel?: CreateTabChannelFn | undefined;
  readonly tabProbeTimeoutMs?: number | undefined;
  readonly onStateChange?:
    | ((state: LockstepClientState<TConfig, TSlotLabel, TMatchStatus>) => void)
    | undefined;
  readonly onSessionConfig?: ((seed: number, config: TConfig) => void) | undefined;
  readonly onError?: ((message: string) => void) | undefined;
  readonly onDrainedTickCommands?: ((commands: readonly TCmd[]) => void) | undefined;
  readonly onSimFrameApplied?: ((appliedTick: number) => void) | undefined;
  readonly onAuthoritativePausedCommands?:
    | ((commands: readonly TCmd[], appliedTick: number) => void)
    | undefined;
  readonly onPauseTransition?:
    | ((paused: boolean, appliedTick: number) => void)
    | undefined;
  readonly onPlayerDirectoryUpdated?:
    | ((players: readonly RoomPlayerProfile[]) => void)
    | undefined;
  readonly onClearOverlays?:
    | ((scope: LockstepOverlayClearScope) => void)
    | undefined;
  readonly onCustomServerFrame?:
    | ((
        frame: TCustomS2C,
        state: LockstepClientState<TConfig, TSlotLabel, TMatchStatus>,
      ) => void)
    | undefined;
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
  private hydrationGate: PendingHydrationGate | null = null;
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
  private cancelClockPingInterval: (() => void) | null = null;
  private nextClockPingSeq = 1;
  private readonly peerLinkStates = new Map<number, PeerLinkState>();
  private connectionEpoch = 0;
  private disposed = false;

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
          this.onDrainedTickCommands?.(entry.commands);
          this.host.pushRemoteTick(this.branchId, entry.tick, entry.commands);
        },
        onDrainBatch: (batch) => {
          for (let i = 0; i < batch.length; i++) {
            const entry = batch[i];
            if (entry !== undefined) {
              this.onDrainedTickCommands?.(entry.commands);
            }
          }
          this.host.pushRemoteCatchup(this.branchId, batch);
        },
      },
      { tickHz: initialHz },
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
            if (this.hydrationGate !== null && !this.hydrationGate.settled) {
              this.hydrationGate.settled = true;
              const gate = this.hydrationGate;
              this.hydrationGate = null;
              gate.reject(new Error(message));
            }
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

      const buffered = this.preHydrationFrames;
      this.preHydrationFrames = [];
      for (let i = 0; i < buffered.length; i++) {
        const raw = buffered[i];
        if (raw !== undefined) {
          this.processDecodedServerFrame(raw);
        }
      }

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

    this.settleHydrationGate(sessionId);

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
    this.settleHydrationGate(sessionId);
    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    this.applyConfirmedFrame(tick, branchId, hashes, matchStatus);
  }

  private settleHydrationGate(sessionId: number): void {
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
    if (
      verifiedBranchId === this.lastConfirmedProcessedBranch &&
      verifiedTick === this.lastConfirmedProcessedTick &&
      this.resolveHostClockMode() === 'rollback'
    ) {
      return;
    }
    this.lastConfirmedProcessedBranch = verifiedBranchId;
    this.lastConfirmedProcessedTick = verifiedTick;

    this.appliedTick = verifiedTick;
    this.latestHashes = {
      branchId: verifiedBranchId,
      tick: verifiedTick,
      hashes,
    };
    this.recordConfirmedHash(verifiedBranchId, verifiedTick, hashes);
    const prevMatchStatus = this.matchStatus;
    this.matchStatus = matchStatus;
    if (prevMatchStatus !== matchStatus) {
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
      matchStatus !== this.lastReportedMatchStatus &&
      matchStatus !== activeStatus;
    const dueForPeriodicHeartbeat =
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastHeartbeatTick &&
      (this.appliedTick % heartbeatInterval === 0 ||
        this.appliedTick % snapshotUploadInterval === 0);

    if (statusTransitioned || dueForPeriodicHeartbeat) {
      this.lastHeartbeatTick = this.appliedTick;
      this.lastReportedMatchStatus = matchStatus;
      this.socket.send(
        this.adapter.protocol.encodeClientHeartbeatFrame({
          branchId: this.branchId,
          tick: this.appliedTick,
          matchStatus,
          hashes,
        }),
      );
    } else if (matchStatus === activeStatus) {
      this.lastReportedMatchStatus = activeStatus;
    }

    if (
      this.autoUploadSnapshots &&
      this.slot === this.uploaderSlot &&
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastUploadedSnapshotTick &&
      this.appliedTick % snapshotUploadInterval === 0 &&
      !this.uploadInFlight
    ) {
      void this.uploadSnapshotNow();
    }
  }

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

  public sendCommands(commands: readonly TCmd[]): boolean {
    const socket = this.getActivePlayerSocket();
    if (socket === null || this.lobbyInLobby || commands.length === 0) {
      return false;
    }

    const normalized = commands.map((cmd, idx) => ({
      ...cmd,
      tick: 0,
      seq: idx >>> 0,
      playerId: this.slot,
    }));
    const bytes = this.adapter.protocol.encodeClientCommandsFrame(
      {
        branchId: this.branchId,
        tick: 0,
        commands: normalized,
      },
      this.config,
    );
    socket.send(bytes);
    if (
      this.resolveHostClockMode() === 'rollback' &&
      !this.paused &&
      this.rollbackHost !== null
    ) {
      this.rollbackHost.enqueueBatch(normalized, this.branchId);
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

      socket.send(
        this.adapter.protocol.encodeClientHeartbeatFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          matchStatus: this.matchStatus,
          hashes: exported.hashes,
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
    }
  }

  public async exportFullReplay(
    explicitReplayCodec?: ReplayCodec<TConfig, TCmd>,
  ): Promise<ExportedLockstepReplay> {
    const activeRoomId = this.roomId;
    if (activeRoomId === null) {
      throw new Error('Not connected to a room');
    }
    const replayCodec = explicitReplayCodec ?? this.adapter.replayCodec;
    if (replayCodec === undefined) {
      throw new Error('No ReplayCodec configured on LockstepClient');
    }

    const exported = await this.host.exportState({ includeCommands: true });
    const finalTick = exported.tick >>> 0;
    const exportedBranch = exported.branchId >>> 0;
    if (exportedBranch !== this.branchId) {
      throw new Error(
        `Room branched during replay export (exported branch #${exportedBranch} vs active branch #${this.branchId}); retry export.`,
      );
    }

    if (exported.minReplayableTick === 0) {
      let bytes: Uint8Array;
      if (this.adapter.exportReplayFromLocalState !== undefined) {
        bytes = this.adapter.exportReplayFromLocalState(exported);
      } else {
        const localCommands = (exported.commands ?? []).filter((cmd) => {
          const t = cmd.tick >>> 0;
          return t >= 1 && t <= finalTick;
        });
        bytes = replayCodec.encode({
          simVersion: this.simVersion,
          seed: this.seed >>> 0,
          config: this.config,
          branchId: exportedBranch,
          finalTick,
          claimedRootHash: exported.hashes.root,
          commands: localCommands,
        });
      }
      return {
        bytes,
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

    const commands: TCmd[] = [];
    for (let i = 0; i < bundle.tickCommands.length; i++) {
      const row = bundle.tickCommands[i];
      if (row === undefined) continue;
      const tick = row.tick >>> 0;
      if (tick < 1 || tick > finalTick) {
        continue;
      }
      const tickCmds = this.adapter.protocol.decodeTickCommands(
        row.commandsBlob,
        tick,
        bundle.config,
      );
      for (let j = 0; j < tickCmds.length; j++) {
        const cmd = tickCmds[j];
        if (cmd !== undefined) {
          commands.push(cmd);
        }
      }
    }

    const bytes = replayCodec.encode({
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

  public async exportDesyncBugBundle(): Promise<
    ClientDiagnosticBugBundle<TSlotLabel>
  > {
    if (this.roomId === null) {
      throw new Error('Not connected to a room');
    }
    const res = await this.fetchFn(
      `${this.baseOrigin}/api/rooms/${encodeURIComponent(this.roomId)}/bug-bundle`,
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch room bug bundle (${res.status})`);
    }
    const serverBundle = this.adapter.protocol.parseRoomBugBundle(await res.json());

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
  ): Promise<RoomCatchupBundle<TConfig, TCmd, TMatchStatus>> {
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
    return this.adapter.protocol.decodeCatchupBundle(new Uint8Array(buf));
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
    this.clearConfirmedHashes();
    this.jitterBuffer.clear();
    this.onClearOverlays?.('hydration');

    this.onSessionConfig?.(bundle.seed, bundle.config);

    if (bundle.snapshot !== null) {
      const snap = bundle.snapshot;
      const catchupTicks = this.adapter.protocol.expandCatchupTickEntries(
        bundle,
        snap.tick,
      );
      try {
        await this.runGatedHydration(() =>
          this.initHostFromSnapshotSession(bundle.seed, bundle.config, {
            snapshotTick: snap.tick,
            snapshot: snap.stateBlob,
            expectedRootHash: snap.rootHash,
            branchId: bundle.branchId,
            catchupTicks,
            paused: bundle.paused,
          }),
        );
        this.hydratedSnapshotTick = snap.tick;
        this.appliedTick = bundle.currentTick;
        if (bundle.paused && (bundle.pendingCommands?.length ?? 0) > 0) {
          this.onAuthoritativePausedCommands?.(
            bundle.pendingCommands ?? [],
            this.appliedTick,
          );
        }
        return;
      } catch (snapErr: unknown) {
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
          this.onAuthoritativePausedCommands?.(
            fallbackBundle.pendingCommands ?? [],
            this.appliedTick,
          );
        }
        return;
      }
    }

    await this.hydrateFromTickZero(bundle);
    if (bundle.paused && (bundle.pendingCommands?.length ?? 0) > 0) {
      this.onAuthoritativePausedCommands?.(
        bundle.pendingCommands ?? [],
        this.appliedTick,
      );
    }
  }

  private async hydrateFromTickZero(
    bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
  ): Promise<void> {
    this.clearConfirmedHashes();
    await this.runGatedHydration(() =>
      this.initHostSession(bundle.seed, bundle.config, bundle.paused),
    );
    if (bundle.branchId > 0) {
      this.latestHashes = null;
      this.host.pushRemoteBranch(bundle.branchId, 0, bundle.paused);
    }
    if (bundle.currentTick > 0) {
      this.latestHashes = null;
      const entries = this.adapter.protocol.expandCatchupTickEntries(bundle, 0);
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
            this.onSessionConfig?.(frame.seed, frame.config);
            this.initHostSession(frame.seed, frame.config, frame.paused);
            if (frame.branchId > 0) {
              this.host.pushRemoteBranch(frame.branchId, 0, frame.paused);
            }
          } else {
            this.host.setPaused(frame.paused);
          }
        }
        this.refreshPeerLinkStates();
        this.syncClockPingLoop();
        this.emitState();
        return;
      }

      case 'tick': {
        if (frame.branchId !== this.branchId) {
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
        if (this.resolveHostClockMode() === 'rollback') {
          this.onDrainedTickCommands?.(frame.commands);
          this.host.pushRemoteTick(this.branchId, frame.tick, frame.commands);
        } else {
          this.jitterBuffer.enqueue(
            frame.tick,
            frame.commands,
            this.appliedTick,
            this.paused,
          );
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
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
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
        if (socket === null || frame.branchId !== this.branchId) {
          return;
        }
        const sample = this.findConfirmedHash(frame.branchId, frame.tick);
        if (sample === null) {
          return;
        }
        if (
          this.resolveHostClockMode() !== 'rollback' &&
          this.appliedTick !== frame.tick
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
          const queued = this.preHydrationFrames;
          this.preHydrationFrames = [];
          for (let i = 0; i < queued.length; i++) {
            const raw = queued[i];
            if (raw !== undefined) {
              this.processDecodedServerFrame(raw);
            }
          }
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
    this.rollbackClock.reset();
    this.peerLinkStates.clear();
    this.jitterBuffer.clear();
    this.hydrating = false;
    this.preHydrationFrames = [];
    this.clearConfirmedHashes();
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
    for (const slot of slots) {
      const connected = hasSlotInMask(this.connectedMask, slot);
      const isLocal = slot === this.slot;
      const ticksBehind = isLocal ? localTicksBehind : 0;
      const status: PeerLinkStatus = isLocal
        ? this.rollbackClock.classifyPeerLink(connected, ticksBehind)
        : connected
          ? 'nominal'
          : 'disconnected';
      const next: PeerLinkState = {
        slot,
        status,
        connected,
        lastConfirmedTick: isLocal ? confirmedTick : this.serverTick,
        ticksBehind,
        rttMs: isLocal ? rttMs : 0,
        jitterMs: isLocal ? jitterMs : 0,
      };
      const prev = this.peerLinkStates.get(slot);
      this.peerLinkStates.set(slot, next);
      if (
        prev === undefined ||
        prev.status !== next.status ||
        prev.connected !== next.connected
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

  private emitState(): void {
    if (!this.disposed) {
      this.onStateChange?.(this.getState());
    }
  }
}
