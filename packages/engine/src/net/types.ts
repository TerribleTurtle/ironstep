import type {
  CatchupSnapshotCompression,
  CatchupTickEntry,
  DefaultDigestSlotLabel,
  DigestSubsystemName,
  LockstepProtocolCodec,
  RoomBugBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RtcInputBundleEntry,
  ServerDesyncAlertPayload,
  ServerRewindProposalPayload,
} from '../protocol/index.ts';
import type { ReplayCodec } from '../sim/replayCodec.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  DevBudgetAdvisorCallback,
  PeerLinkState,
  RollbackConfig,
  RollbackTelemetry,
  StateDigest,
} from '../sim/types.ts';
import type { OpenRoomSocketFn, RoomFetchFn } from './browserSocket.ts';
import type {
  CreateRtcPeerConnectionFn,
  RtcIceServerConfig,
} from './rtcPeerMesh.ts';
import type { CreateTabChannelFn } from './tabTokenLease.ts';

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
    options?: { readonly confirmed?: boolean },
  ): void;
  pushRemoteCatchup(branchId: number, ticks: readonly CatchupTickEntry<TCmd>[]): void;
  pushRemoteBranch(branchId: number, targetTick: number, pause?: boolean): void;
  exportState(options?: {
    readonly includeCommands?: boolean;
    readonly targetTick?: number;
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
  /** Optional early P2P peer-input hint injection (omitted by minimal rollback mock hosts). */
  pushPeerInputHints?(
    branchId: number,
    senderSlot: number,
    entries: readonly RtcInputBundleEntry<TCmd>[],
  ): void;
  /** Optional purge of a demoted P2P peer's unconfirmed speculative hints. */
  clearPeerInputHints?(branchId: number, senderSlot: number): void;
}

export function isRollbackSimHost<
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

export interface LockstepP2pOptions {
  /** Enable opt-in `2–4P` WebRTC DataChannel peer links (defaults to `true` when object is provided). */
  readonly enabled?: boolean | undefined;
  /** Redundant `K`-tick bundle depth (`1..16`, defaults to `6`). */
  readonly redundancyK?: number | undefined;
  /** Maximum active players eligible for full-mesh P2P (`2..4`, defaults to `4`). */
  readonly maxPlayers?: number | undefined;
  /** Static ICE servers (defaults to Cloudflare + Google public STUN). */
  readonly iceServers?: readonly RtcIceServerConfig[] | undefined;
  /** Async ICE server resolver (e.g. ephemeral TURN credentials). */
  readonly resolveIceServers?:
    | (() => Promise<readonly RtcIceServerConfig[]> | readonly RtcIceServerConfig[])
    | undefined;
  /** Connect timeout before per-link WS fallback in ms (defaults to `8000`). */
  readonly connectTimeoutMs?: number | undefined;
  /** Interval between P2P RTT probes in ms (defaults to `1000`). */
  readonly pingIntervalMs?: number | undefined;
  /** Optional unordered DataChannel label (defaults to `'ironstep.p2p'`). */
  readonly dataChannelLabel?: string | undefined;
  /** Injectable `RTCPeerConnection` factory for deterministic headless tests. */
  readonly createPeerConnection?: CreateRtcPeerConnectionFn | undefined;
  /** One-shot timeout scheduler override for deterministic tests. */
  readonly scheduleTimeout?: ((cb: () => void, delayMs: number) => () => void) | undefined;
  /** Enable verified `K`-tick tail gossip (`0xd2`) over P2P (defaults to `true`). */
  readonly enableTickGossip?: boolean | undefined;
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
  /**
   * Automatically capture and freeze the first `ClientDiagnosticBugBundle` in the background
   * when `desyncAlert` arrives, before reconnect, rewind, or room reset clears local state.
   * Defaults to `true`.
   */
  readonly autoFreezeDesyncBundle?: boolean | undefined;
  /** Fires once when the first auto-frozen `ClientDiagnosticBugBundle` completes capture. */
  readonly onDesyncBundleFrozen?:
    | ((bundle: ClientDiagnosticBugBundle<TSlotLabel>) => void)
    | undefined;
  /** Opt-in sync mode (`'lockstep'` default; `'rollback'` requires a `RollbackSimHost`). */
  readonly syncMode?: LockstepSyncMode | undefined;
  /** Opt-in server-to-client catch-up snapshot compression (`'none'` default; `'lz4'` requests LZ4-compressed snapshots on `GET /catchup`). */
  readonly catchupSnapshotCompression?: CatchupSnapshotCompression | undefined;
  /** Opt-in client-to-server snapshot upload compression (`'none'` default; `'lz4'` compresses `WS_C2S_SNAPSHOT_UPLOAD` when server advertises support). */
  readonly snapshotUploadCompression?: CatchupSnapshotCompression | undefined;
  /** Maximum raw snapshot size accepted on catch-up & chunked uploads (`1,024..NET_TUNING.maxChunkedSnapshotBytes`, defaults to `4 MiB`). */
  readonly maxSnapshotBytes?: number | undefined;
  /** Rollback tuning forwarded when `syncMode === 'rollback'`. */
  readonly rollback?: RollbackConfig | undefined;
  /** Opt-in `2–4P` WebRTC DataChannel P2P transport (defaults to `false` — pure WS relay). */
  readonly p2p?: boolean | LockstepP2pOptions | undefined;
  /** Interval in ms between gated `CLOCK_PING` probes in rollback mode (`>= 250`, defaults to `500`). */
  readonly clockPingIntervalMs?: number | undefined;
  /** Enable conservative auto-delay with hysteresis in rollback mode (defaults to `false`). */
  readonly autoInputDelay?: boolean | undefined;
  /** Monotonic millisecond clock override for deterministic tests. */
  readonly now?: (() => number) | undefined;
  /** Interval timer scheduler override for deterministic tests. */
  readonly scheduleInterval?: ((cb: () => void, intervalMs: number) => () => void) | undefined;
  /** One-shot timeout scheduler override (used by `TickJitterBuffer` and P2P fallback) for deterministic tests. */
  readonly scheduleTimeout?: ((cb: () => void, delayMs: number) => () => void) | undefined;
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
  /** Fires when an early P2P input hint bundle delivers unseen commands for a remote peer tick. */
  readonly onPeerInputHint?:
    | ((senderSlot: number, tick: number, commands: readonly TCmd[]) => void)
    | undefined;
  /** Fires when an abusive or mismatched P2P peer is demoted back to WS relay so overlays can purge its pending hints. */
  readonly onPeerDemoted?: ((senderSlot: number) => void) | undefined;
  /** Fires when a peer sends a game-defined `RTC_P2P_CUSTOM` (`0xd5`) frame over P2P. */
  readonly onCustomPeerFrame?:
    | ((
        senderSlot: number,
        customOpcode: number,
        payload: Uint8Array,
        state: LockstepClientState<TConfig, TSlotLabel, TMatchStatus>,
      ) => void)
    | undefined;
  /** Opt-in dev budget advisor callback (zero-cost when omitted; warns when full-mesh P2P exceeds 4 players). */
  readonly onBudgetWarning?: DevBudgetAdvisorCallback | undefined;
}

/** Internal confirmed-hash record shared between `LockstepClient` and diagnostic export helpers. */
export interface VerifiedHashSample {
  readonly branchId: number;
  readonly tick: number;
  readonly hashes: StateDigest;
  snapshotSha256?: Uint8Array | undefined;
}
