import {
  HEX_TOKEN_RE,
  NET_TUNING,
  WS_C2S_COMMANDS,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
  bytesToHex,
  coerceBinaryPayload,
  countMaskBits,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  resolveLockstepTickIntervals,
  sanitizeDisplayName,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  JoinRoomResponse,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSnapshotRecord,
} from '../protocol/index.ts';
import { DEFAULT_TICK_HZ, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
} from '../sim/types.ts';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  FrameDeliveryMode,
  RoomCustomFrameContext,
  RoomHostPort,
  RoomInspectionSummary,
  RoomLockstepAdapter,
  RoomQuotaPort,
  UploadSnapshotRpcResult,
} from './hostPort.ts';
import {
  DEFAULT_PEER_LINK_POLICY,
  ServerPeerLinkTracker,
} from './peerLinkTracker.ts';
import type {
  PeerLinkRoomPolicy,
  PeerLinkTransition,
} from './peerLinkTracker.ts';
import { RoomCommandQueue } from './roomCommandQueue.ts';
import { RoomConsensusController } from './roomConsensusController.ts';
import {
  createRoomCapacityLimitedError,
  createRoomFullError,
  createRoomNotInitializedError,
  generateSeedU32,
  generateSessionTokenHex,
  isActivePlayerAttachment,
  resolvePausedBySlot,
  sha256TokenBytes,
  timingSafeEqualBytes,
} from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import { RoomLobbyController } from './roomLobbyController.ts';
import { RoomMetronome } from './roomMetronome.ts';
import { RoomPeerRegistry, createRoomStateView } from './roomPeerRegistry.ts';
import { RoomRewindVoteState } from './roomRewindVote.ts';
import type { RewindVoteOutcome } from './roomRewindVote.ts';
import { RoomSqlStore } from './roomStore.ts';
import type { RoomSqlPort } from './sqlPort.ts';

export const CLOCK_PING_COOLDOWN_MS = 250 as const;
export const RTC_SIGNAL_RATE_LIMIT_MAX = 64 as const;
export const RTC_SIGNAL_RATE_LIMIT_WINDOW_MS = 5000 as const;
export const DEFAULT_MAX_CONNECTED_SPECTATORS = 32 as const;

const CONTROL_FRAME_RATE_LIMIT_MAX = 16 as const;
const SAFE_SPOT_DISMISS_RATE_LIMIT_MAX = 32 as const;
const CONTROL_FRAME_RATE_LIMIT_WINDOW_MS = 5000 as const;

export function createUninitializedRoomInspection<
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
>(options: {
  readonly simVersion: string;
  readonly matchStatus: TMatchStatus;
  readonly seed?: number;
  readonly branchId?: number;
  readonly currentTick?: number;
  readonly paused?: boolean;
  readonly activeTimer?: boolean;
  readonly connectedSockets?: number;
}): RoomInspectionSummary<TSlotLabel, TMatchStatus> {
  return {
    initialized: false,
    simVersion: options.simVersion,
    seed: options.seed ?? 1337,
    branchId: options.branchId ?? 0,
    currentTick: options.currentTick ?? 0,
    paused: options.paused ?? false,
    matchStatus: options.matchStatus,
    activeTimer: options.activeTimer ?? false,
    connectedSockets: options.connectedSockets ?? 0,
    connectedPlayerMask: 0,
    uploaderSlot: 0,
    tickCommandRowCount: 0,
    snapshotTicks: [],
    safeSpots: [],
    desync: null,
    inLobby: false,
    lobbyReadyMask: 0,
    lobbyCountdownMs: 0,
    peerLinkStatuses: {},
  };
}

export interface LockstepRoomCoreOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TPeer extends object = object,
> {
  readonly adapter: RoomLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    TPeer
  >;
  readonly sql: RoomSqlPort;
  readonly host: RoomHostPort<TPeer>;
  readonly roomIdLabel?: string;
  readonly maxConnectedSpectators?: number;
  /** Maximum raw snapshot size accepted by this room (`1,024..NET_TUNING.maxChunkedSnapshotBytes`, defaults to `NET_TUNING.maxSnapshotBytes` = 4 MiB). */
  readonly maxSnapshotBytes?: number;
  readonly nowMs?: () => number;
  readonly quota?: RoomQuotaPort;
}

/**
 * Runtime-agnostic SQLite-backed deterministic lockstep room state machine shared
 * by `@terribleturtles/ironstep/cloudflare` (`LockstepRoomDO`) and
 * `@terribleturtles/ironstep/node` (`NodeRoomServer`).
 *
 * Speaks identical `/protocol` binary frames across hosts, uses an in-memory
 * drift-corrected metronome (`0` `setAlarm()` calls), atomic `transactionSync`
 * mutations, and a channel-aware transport seam (`FrameDeliveryMode`).
 */
export class LockstepRoomCore<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TPeer extends object = object,
> {
  public readonly adapter: RoomLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    TPeer
  >;

  private readonly host: RoomHostPort<TPeer>;
  private readonly maxConnectedSpectators: number;
  private readonly maxSnapshotBytes: number;
  private readonly nowMsOverride: (() => number) | undefined;
  private readonly store: RoomSqlStore;
  private readonly peers: RoomPeerRegistry<TPeer>;
  private readonly quota: RoomQuotaPort | undefined;
  private readonly metronome: RoomMetronome;
  private readonly lobby: RoomLobbyController<TConfig, TPeer>;
  private readonly rewindVote: RoomRewindVoteState;
  private readonly peerLinkTracker: ServerPeerLinkTracker;
  private readonly commandQueue: RoomCommandQueue<TConfig, TCmd>;
  private readonly consensus: RoomConsensusController<
    TConfig,
    TSlotLabel,
    TMatchStatus,
    TPeer
  >;

  private initialized = false;
  private disposed = false;
  private roomIdLabel: string;
  private simVersion: string;
  private seed = 1337;
  private roomConfig: TConfig;
  private branchId = 0;
  private currentTick = 0;
  private paused = false;
  private pausedBySlot = 0;
  private matchStatus: TMatchStatus;
  private endedMatchContinueEnabled = false;

  private pendingRoomInit: Promise<void> | null = null;
  private hasUnpersistedQuietTick = false;

  private readonly lastClockPingByUid = new Map<string, number>();
  private readonly rtcSignalTimestampsByUid = new Map<string, number[]>();
  private readonly controlFrameTimestampsByKey = new Map<string, number[]>();

  public constructor(
    options: LockstepRoomCoreOptions<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S,
      TPeer
    >,
  ) {
    const { adapter, sql, host } = options;
    if (
      options.maxConnectedSpectators !== undefined &&
      (!Number.isInteger(options.maxConnectedSpectators) ||
        options.maxConnectedSpectators < 0)
    ) {
      throw new RangeError(
        `Invalid maxConnectedSpectators: ${options.maxConnectedSpectators} (expected integer >= 0)`,
      );
    }
    if (
      adapter.maxConnectedSpectators !== undefined &&
      (!Number.isInteger(adapter.maxConnectedSpectators) ||
        adapter.maxConnectedSpectators < 0)
    ) {
      throw new RangeError(
        `Invalid maxConnectedSpectators: ${adapter.maxConnectedSpectators} (expected integer >= 0)`,
      );
    }
    const rawMaxSnapshotBytes =
      options.maxSnapshotBytes ?? NET_TUNING.maxSnapshotBytes;
    if (
      !Number.isInteger(rawMaxSnapshotBytes) ||
      rawMaxSnapshotBytes < 1024 ||
      rawMaxSnapshotBytes > NET_TUNING.maxChunkedSnapshotBytes
    ) {
      throw new RangeError(
        `Invalid maxSnapshotBytes: ${options.maxSnapshotBytes} (expected integer in 1024..${NET_TUNING.maxChunkedSnapshotBytes})`,
      );
    }
    this.adapter = adapter;
    this.host = host;
    this.maxConnectedSpectators =
      options.maxConnectedSpectators ??
      adapter.maxConnectedSpectators ??
      DEFAULT_MAX_CONNECTED_SPECTATORS;
    this.maxSnapshotBytes = rawMaxSnapshotBytes;
    this.nowMsOverride = options.nowMs;
    this.roomIdLabel = options.roomIdLabel ?? 'room';
    this.simVersion = adapter.simVersion;
    this.roomConfig = adapter.createDefaultConfig();
    this.matchStatus = adapter.activeMatchStatus;

    const customNowMs = options.nowMs ?? adapter.nowMs;
    const hostSetTimer = host.setTimer;
    const hostClearTimer = host.clearTimer;
    if ((hostSetTimer === undefined) !== (hostClearTimer === undefined)) {
      throw new TypeError(
        'RoomHostPort must provide both setTimer and clearTimer together',
      );
    }
    const hasCustomTimers =
      hostSetTimer !== undefined && hostClearTimer !== undefined;
    const hostTimers = hasCustomTimers
      ? {
          setTimer: (fn: () => void, delayMs: number) =>
            hostSetTimer.call(host, fn, delayMs),
          clearTimer: (handle: unknown) => hostClearTimer.call(host, handle),
        }
      : {};

    this.store = new RoomSqlStore(sql);
    this.peers = new RoomPeerRegistry<TPeer>(host, adapter.protocol.maxPlayers);
    this.peerLinkTracker = new ServerPeerLinkTracker(adapter.peerLinkThresholds);
    this.quota = options.quota;
    this.metronome = new RoomMetronome({
      resolveTickHz: () => this.resolveRoomTickHz(),
      shouldRun: () => this.shouldRunMetronome(),
      onStepTick: () => this.closeNextTickSync(),
      onStop: (persistMeta) => {
        this.peerLinkTracker.setActiveTicking(false, this.nowMs());
        if (persistMeta && this.initialized) {
          this.persistRoomMetaSync();
        }
        this.quota?.flush();
      },
      // Only couple custom nowMs into RoomMetronome when virtual timers are also injected,
      // keeping real-timer metronomes on monotonic performance.now().
      ...(hasCustomTimers && customNowMs !== undefined ? { nowMs: customNowMs } : {}),
      ...hostTimers,
    });
    const mergePaused = adapter.mergePausedCommands;
    this.commandQueue = new RoomCommandQueue<TConfig, TCmd>({
      encodeTickCommands: (cmds, cfg) =>
        this.adapter.protocol.encodeTickCommands(cmds, cfg),
      decodeTickCommands: (bytes, tick, cfg) =>
        this.adapter.protocol.decodeTickCommands(bytes, tick, cfg),
      stampIngressCommand: (cmd, tick, seq, slot, cfg) =>
        this.adapter.stampIngressCommand(cmd, tick, seq, slot, cfg),
      ...(mergePaused !== undefined
        ? {
            mergePausedCommands: (existing, incoming, cfg) =>
              mergePaused.call(this.adapter, existing, incoming, cfg),
          }
        : {}),
    });
    const roomState = createRoomStateView<TConfig>({
      initialized: () => this.initialized,
      branchId: () => this.branchId,
      currentTick: () => this.currentTick,
      seed: () => this.seed,
      simVersion: () => this.simVersion,
      roomConfig: () => this.roomConfig,
      endedMatchContinueEnabled: () => this.endedMatchContinueEnabled,
      nowMs: () => this.nowMs(),
    });

    this.consensus = new RoomConsensusController<
      TConfig,
      TSlotLabel,
      TMatchStatus,
      TPeer
    >({
      state: roomState,
      peers: this.peers,
      adapter: this.adapter,
      store: this.store,
      maxSnapshotBytes: this.maxSnapshotBytes,
      resolveRoomTickHz: () => this.resolveRoomTickHz(),
      commitSnapshotUpsert: (input) => {
        this.store.transactionSync(() => {
          this.store.upsertSnapshot(input);
          this.store.updateCurrentTick(this.currentTick);
          this.store.pruneSnapshots();
        });
        this.hasUnpersistedQuietTick = false;
      },
      commitDesyncHalt: (desyncRecord, hashA, hashB) => {
        this.paused = true;
        this.pausedBySlot = 0;
        this.store.transactionSync(() => {
          this.store.deleteSnapshotAtTick(desyncRecord.tick);
          this.store.upsertRoomDesync(desyncRecord);
          this.persistRoomMetaSync();
        });
        this.peerLinkTracker.setActiveTicking(false, this.nowMs());
        this.metronome.stop(false);
        this.broadcastBinary(
          this.adapter.protocol.encodeServerDesyncAlertFrame({
            slotA: desyncRecord.slotA,
            slotB: desyncRecord.slotB,
            subsystem: desyncRecord.subsystem,
            branchId: desyncRecord.branchId,
            tick: desyncRecord.tick,
            hashA,
            hashB,
          }),
        );
        this.broadcastBinary(
          this.adapter.protocol.encodeServerPauseStateFrame({
            paused: true,
            matchStatus: this.matchStatus,
            actorSlot: 0,
            branchId: this.branchId,
            currentTick: this.currentTick,
          }),
        );
      },
      commitMatchEndedConsensus: (actorSlot, reportedStatus) => {
        this.matchStatus = reportedStatus;
        this.paused = true;
        this.pausedBySlot = 0;
        this.peerLinkTracker.setActiveTicking(false, this.nowMs());
        this.metronome.stop(true);
        this.broadcastBinary(
          this.adapter.protocol.encodeServerPauseStateFrame({
            paused: true,
            matchStatus: this.matchStatus,
            actorSlot,
            branchId: this.branchId,
            currentTick: this.currentTick,
          }),
        );
      },
    });
    const validateLobby = adapter.validateLobbyConfig;
    this.lobby = new RoomLobbyController<TConfig, TPeer>({
      state: roomState,
      peers: this.peers,
      protocol: this.adapter.protocol,
      getPlayerCount: (cfg) => this.adapter.getPlayerCount(cfg),
      assertValidRoomPlayerCount: (cfg) => this.assertValidRoomPlayerCount(cfg),
      ...(validateLobby !== undefined
        ? {
            validateLobbyConfig: (nextConfig, validationCtx) =>
              validateLobby.call(adapter, nextConfig, validationCtx),
          }
        : {}),
      getLobbyPolicy: () => this.adapter.lobbyPolicy,
      getMaxClaimedPlayerSlot: () => this.store.getMaxClaimedPlayerSlot(),
      ...hostTimers,
      requirePlayerRole: (peer, attachment, msg) =>
        this.requirePlayerRole(peer, attachment, msg),
      encodePlayerDirectoryFrame: (connectedMask) =>
        this.encodePlayerDirectoryFrameSync(connectedMask),
      persistLobbyColumns: (inLobby, readyMask, launchAtMs) =>
        this.store.updateLobbyColumns(inLobby, readyMask, launchAtMs),
      commitLobbyConfig: (nextSeed, validatedConfig, nextConfigBlob) => {
        this.store.transactionSync(() => {
          this.store.applyLobbyConfigUpdate(nextSeed, nextConfigBlob);
        });
        this.seed = nextSeed;
        this.roomConfig = validatedConfig;
        this.consensus.clearOnConfigUpdate();
      },
      onMatchLaunch: (actorSlot) => {
        this.paused = false;
        this.pausedBySlot = 0;
        this.store.transactionSync(() => {
          this.persistRoomMetaSync();
        });
        this.peerLinkTracker.reset(
          this.peers.getConnectedPlayerMask(),
          this.adapter.protocol.maxPlayers,
          this.nowMs(),
          this.shouldRunMetronome(),
        );
        this.broadcastBinary(this.lobby.encodeStateFrame());
        this.broadcastBinary(
          this.adapter.protocol.encodeServerPauseStateFrame({
            paused: false,
            matchStatus: this.matchStatus,
            actorSlot,
            branchId: this.branchId,
            currentTick: this.currentTick,
          }),
        );
        this.syncMetronome();
      },
      onReturnToLobby: (actorSlot) => {
        this.resetRoomMatchSync({
          actorSlot,
          seed: this.seed,
          config: this.roomConfig,
          paused: true,
          enterLobby: true,
        });
      },
      consumeReadyQuota: (playerUid) =>
        this.consumeControlFrameQuota(
          'lobbyReady',
          playerUid,
          this.nowMs(),
          CONTROL_FRAME_RATE_LIMIT_MAX,
        ),
    });
    this.rewindVote = new RoomRewindVoteState(adapter.protocol.maxPlayers);
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public getRoomIdLabel(): string {
    return this.roomIdLabel;
  }

  public getOpenPeerCount(): number {
    return this.peers.getOpenPeerCount();
  }

  public getConnectedPlayerCount(excludePeer?: TPeer): number {
    return this.peers.getConnectedPlayerCount(excludePeer);
  }

  public canAcceptAuthenticatedPeer(
    identity: SocketAttachment,
    maxSpectatorsOverride?: number,
    excludePeer?: TPeer,
  ): boolean {
    return this.peers.canAcceptSpectator(
      identity,
      maxSpectatorsOverride ?? this.maxConnectedSpectators,
      excludePeer,
    );
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.metronome.clearTimer();
    this.lobby.clearCountdownTimer();
    if (this.initialized) {
      try {
        if (this.commandQueue.hasScheduledFuture) {
          this.commandQueue.drainFutureIntoPending(
            (this.currentTick + 1) >>> 0,
            this.roomConfig,
          );
        }
        this.persistRoomMetaSync();
      } catch {
        // Ignore if SQLite handle was already closed externally
      }
    }
    this.quota?.flush();
    this.peers.clear();
    this.lastClockPingByUid.clear();
    this.rtcSignalTimestampsByUid.clear();
    this.controlFrameTimestampsByKey.clear();
  }

  public rehydrateFromStorageSync(): void {
    const maxPlayers = this.adapter.protocol.maxPlayers;
    const rehydratedMask = this.peers.rehydrateFromHost();

    if (this.store.hasRoomMetaTable()) {
      this.store.ensureMetaLobbyColumns();
      const meta = this.store.readRoomMeta();
      if (meta !== null) {
        const config = this.adapter.protocol.decodeConfig(meta.configBlob);
        const branchId = meta.branchId;
        const maxCmdTick = this.store.readMaxCommandTick();
        const maxSnapTick = this.store.readMaxVerifiedSnapshotTick(branchId);
        const maxPersistedTick =
          Math.max(meta.currentTick, maxCmdTick, maxSnapTick) >>> 0;

        this.initialized = true;
        this.simVersion = meta.simVersion;
        this.seed = meta.seed;
        this.roomConfig = config;
        this.branchId = branchId;
        this.currentTick = maxPersistedTick;
        this.paused = meta.paused;
        this.pausedBySlot = resolvePausedBySlot(
          this.paused,
          meta.pausedBySlot,
          maxPlayers,
        );
        this.matchStatus = this.decodeStoredMatchStatus(meta.matchStatus);
        this.endedMatchContinueEnabled = meta.sandboxContinue;
        this.lobby.hydrateFromMeta(
          meta.inLobby && maxPersistedTick === 0,
          meta.lobbyReadyMask,
          meta.lobbyLaunchAtMs,
        );

        this.commandQueue.restoreFromBlob(
          meta.pendingCommandsBlob,
          (maxPersistedTick + 1) >>> 0,
          this.paused,
          config,
        );

        this.consensus.setActiveDesync(
          this.store.readRoomDesync(
            branchId,
            this.adapter.protocol.digestSlotLabels,
          ),
        );

        const rewindRow = this.store.readRewindProposal();
        let committedRewindOnWake = false;
        if (
          this.rewindVote.rehydrate(
            rewindRow,
            branchId,
            maxPersistedTick,
            rehydratedMask !== 0 ? rehydratedMask : undefined,
          )
        ) {
          this.store.clearRewindProposal();
        } else if (rewindRow !== null) {
          const wakeOutcome =
            rehydratedMask !== 0
              ? this.rewindVote.evaluateRehydratedQuorum(
                  rehydratedMask,
                  branchId,
                )
              : { kind: 'noop' as const };
          if (wakeOutcome.kind === 'commit') {
            this.commitRewindSync(
              wakeOutcome.targetTick,
              wakeOutcome.nextPaused,
              wakeOutcome.actorSlot,
            );
            committedRewindOnWake = true;
          } else if (wakeOutcome.kind === 'cancelled') {
            this.store.clearRewindProposal();
          } else {
            this.persistRewindProposalSync();
          }
        }

        if (!committedRewindOnWake && meta.tickDirty) {
          const nextBranchId = (branchId + 1) >>> 0;
          this.store.transactionSync(() => {
            this.store.applyWakeTickRecovery(nextBranchId, maxPersistedTick);
          });
          this.branchId = nextBranchId;
          this.currentTick = maxPersistedTick;
          this.commandQueue.clear();
          this.rewindVote.clear();
          this.consensus.resetForNewBranch();
          this.consensus.setActiveDesync(
            this.store.readRoomDesync(
              nextBranchId,
              this.adapter.protocol.digestSlotLabels,
            ),
          );
          this.broadcastBinary(
            this.adapter.protocol.encodeServerRemoteBranchFrame({
              paused: this.paused,
              actorSlot: 0,
              branchId: this.branchId,
              targetTick: this.currentTick,
            }),
          );
        } else if (!committedRewindOnWake && maxPersistedTick !== meta.currentTick) {
          this.store.updateCurrentTick(maxPersistedTick);
        }
        this.hasUnpersistedQuietTick = false;
      }
    }

    this.lobby.reconcileAfterRehydrate();
    const claimedSlots = this.initialized
      ? this.store.readTakenPlayerSlots()
      : new Set<number>();
    this.peerLinkTracker.rehydrate(
      rehydratedMask,
      claimedSlots,
      maxPlayers,
      this.nowMs(),
      this.shouldRunMetronome(),
      this.initialized && !this.lobby.inLobby && this.currentTick > 0,
    );
    this.syncMetronome(undefined, false);
  }

  public async createOrJoinRoom(
    roomId: string,
    request?: TJoinReq,
    options: CreateOrJoinRoomOptions = {},
  ): Promise<JoinRoomResponse<TMatchStatus>> {
    this.assertNotDisposed();
    this.roomIdLabel = roomId;
    const req = request;

    while (!this.initialized && this.pendingRoomInit !== null) {
      try {
        await this.pendingRoomInit;
      } catch {
        // Prior creator failed; re-check pendingRoomInit before attempting initialization.
      }
      this.assertNotDisposed();
    }

    if (
      this.initialized &&
      req?.sessionToken !== undefined &&
      req.sessionToken.length > 0
    ) {
      const existing = await this.authenticateSessionToken(req.sessionToken);
      this.assertNotDisposed();
      const wantsSpectator = req.spectator === true;
      if (
        existing !== null &&
        this.initialized &&
        (existing.role === 'spectator') === wantsSpectator
      ) {
        this.quota?.recordDirectRequest();
        if (
          existing.slot >= 1 &&
          existing.role !== 'spectator' &&
          req.displayName !== undefined
        ) {
          const cleanName = sanitizeDisplayName(req.displayName);
          if (cleanName !== null) {
            this.store.updatePlayerDisplayName(existing.slot, cleanName);
          }
        }
        return this.buildJoinResponse(
          roomId,
          existing.slot,
          existing.playerUid,
          req.sessionToken.toLowerCase(),
          existing.role,
        );
      }
    }

    if (!this.initialized) {
      if (req?.spectator === true) {
        throw createRoomNotInitializedError(
          `Room "${roomId}" has not been initialized yet; a player must create it first`,
        );
      }
      const config =
        req !== undefined
          ? this.adapter.createRoomConfig(req)
          : this.adapter.createDefaultConfig();
      this.assertValidRoomPlayerCount(config);
      const seed =
        req?.seed !== undefined ? req.seed >>> 0 : generateSeedU32();
      const configBlob = this.adapter.protocol.encodeConfig(config);
      const activeStatus = this.adapter.activeMatchStatus;
      const startInLobby =
        req?.waitingRoom === true ||
        (req?.waitingRoom === undefined && this.adapter.defaultWaitingRoom === true);
      const initialPaused = startInLobby;
      const creatorSessionToken = generateSessionTokenHex();
      const creatorPlayerUid = crypto.randomUUID();
      const creatorDisplayName =
        (req?.displayName !== undefined
          ? sanitizeDisplayName(req.displayName)
          : null) ?? formatDefaultPlayerName(1);

      let creatorResponse: JoinRoomResponse<TMatchStatus> | null = null;
      const initPromise = (async () => {
        const creatorTokenHash = await sha256TokenBytes(creatorSessionToken);
        await this.quota?.assertAndConsumeNewRoom(options.creatorIpHash);
        this.assertNotDisposed();
        if (this.initialized) {
          return;
        }
        this.store.transactionSync(() => {
          this.store.initRoomMeta({
            simVersion: this.adapter.simVersion,
            seed,
            configBlob,
            paused: initialPaused,
            matchStatus: activeStatus,
            inLobby: startInLobby,
          });
          this.store.insertPlayer({
            slot: 1,
            playerUid: creatorPlayerUid,
            role: 'host',
            tokenSha256: creatorTokenHash,
            displayName: creatorDisplayName,
          });
        });

        this.initialized = true;
        this.simVersion = this.adapter.simVersion;
        this.seed = seed;
        this.roomConfig = config;
        this.branchId = 0;
        this.currentTick = 0;
        this.paused = initialPaused;
        this.pausedBySlot = 0;
        this.matchStatus = activeStatus;
        this.endedMatchContinueEnabled = false;
        this.lobby.resetState(startInLobby);
        this.peerLinkTracker.reset(
          0,
          this.adapter.protocol.maxPlayers,
          this.nowMs(),
          false,
        );
        creatorResponse = this.buildJoinResponse(
          roomId,
          1,
          creatorPlayerUid,
          creatorSessionToken,
          'host',
        );
      })();

      this.pendingRoomInit = initPromise;
      try {
        await initPromise;
      } finally {
        if (this.pendingRoomInit === initPromise) {
          this.pendingRoomInit = null;
        }
      }
      if (creatorResponse !== null) {
        return creatorResponse;
      }
    }

    this.quota?.recordDirectRequest();

    const sessionToken = generateSessionTokenHex();
    const tokenHash = await sha256TokenBytes(sessionToken);
    this.assertNotDisposed();
    const playerUid = crypto.randomUUID();

    if (req?.spectator === true) {
      this.store.transactionSync(() => {
        this.store.insertSpectatorAndPrune(playerUid, tokenHash);
      });
      return this.buildJoinResponse(roomId, 0, playerUid, sessionToken, 'spectator');
    }

    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    const { assignedSlot, role } = this.store.transactionSync(() => {
      const takenSlots = this.store.readTakenPlayerSlots();
      let candidateSlot = 0;
      for (let candidate = 1; candidate <= playerCount; candidate++) {
        if (!takenSlots.has(candidate)) {
          candidateSlot = candidate;
          break;
        }
      }
      if (candidateSlot === 0) {
        throw createRoomFullError(roomId, playerCount);
      }
      const resolvedRole: RoomRole = candidateSlot === 1 ? 'host' : 'guest';
      const displayName =
        (req?.displayName !== undefined
          ? sanitizeDisplayName(req.displayName)
          : null) ?? formatDefaultPlayerName(candidateSlot);
      this.store.insertPlayer({
        slot: candidateSlot,
        playerUid,
        role: resolvedRole,
        tokenSha256: tokenHash,
        displayName,
      });
      return { assignedSlot: candidateSlot, role: resolvedRole };
    });

    return this.buildJoinResponse(roomId, assignedSlot, playerUid, sessionToken, role);
  }

  public async getCatchupBundleBytes(
    options: CatchupQueryOptions = {},
  ): Promise<Uint8Array> {
    this.quota?.recordDirectRequest();
    this.assertInitialized();
    const bundle = this.readCatchupBundleSync(options);
    return options.snapshotCompression !== undefined
      ? this.adapter.protocol.encodeCatchupBundle(bundle, {
          snapshotCompression: options.snapshotCompression,
        })
      : this.adapter.protocol.encodeCatchupBundle(bundle);
  }

  public async getRoomInspection(): Promise<
    RoomInspectionSummary<TSlotLabel, TMatchStatus>
  > {
    this.quota?.recordDirectRequest();
    if (!this.initialized) {
      return createUninitializedRoomInspection({
        simVersion: this.simVersion,
        seed: this.seed,
        branchId: this.branchId,
        currentTick: this.currentTick,
        paused: this.paused,
        matchStatus: this.matchStatus,
        activeTimer: this.metronome.isActive || this.lobby.hasActiveTimer,
        connectedSockets: this.peers.getOpenPeerCount(),
      });
    }

    return {
      initialized: this.initialized,
      simVersion: this.simVersion,
      seed: this.seed,
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      matchStatus: this.matchStatus,
      activeTimer: this.metronome.isActive || this.lobby.hasActiveTimer,
      connectedSockets: this.peers.getOpenPeerCount(),
      connectedPlayerMask: this.peers.getConnectedPlayerMask(),
      uploaderSlot: this.peers.getDesignatedUploaderSlot(),
      tickCommandRowCount: this.store.readTickCommandCount(),
      snapshotTicks: this.store.readVerifiedSnapshotTicks(),
      safeSpots: this.store.readSafeSpots(),
      desync: this.consensus.getActiveDesync(),
      inLobby: this.lobby.inLobby,
      lobbyReadyMask: this.lobby.readyMask,
      lobbyCountdownMs: this.lobby.getCountdownMs(),
      peerLinkStatuses: this.peerLinkTracker.getAllStatuses(),
    };
  }

  public async uploadSnapshot(
    sessionToken: string,
    branchId: number,
    tick: number,
    rootHash: number,
    stateBlob: Uint8Array,
  ): Promise<UploadSnapshotRpcResult> {
    this.quota?.recordDirectRequest();
    this.assertInitialized();
    const auth = await this.authenticateSessionToken(sessionToken);
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    if (auth === null || !isActivePlayerAttachment(auth, playerCount)) {
      return { accepted: false, reason: 'Unauthorized snapshot uploader' };
    }
    if (this.lobby.inLobby) {
      return { accepted: false, reason: 'Room is in waiting room' };
    }
    return this.consensus.acceptPeerSnapshotSync(
      auth.slot,
      branchId,
      tick,
      rootHash,
      stateBlob,
    );
  }

  public async exportBugBundle(
    roomId = this.roomIdLabel,
  ): Promise<RoomBugBundle<TSlotLabel>> {
    this.quota?.recordDirectRequest();
    this.assertInitialized();
    const rows = this.store.readTickCommandsUpTo(this.currentTick);

    const allCommands: TCmd[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) continue;
      const decoded = this.adapter.protocol.decodeTickCommands(
        row.commandsBlob,
        row.tick,
        this.roomConfig,
      );
      for (let c = 0; c < decoded.length; c++) {
        const cmd = decoded[c];
        if (cmd !== undefined) {
          allCommands.push(cmd);
        }
      }
    }

    const replayStream = this.adapter.encodeReplayCommandStream(
      allCommands,
      this.roomConfig,
    );
    return {
      roomId,
      simVersion: this.simVersion,
      seed: this.seed,
      configHex: bytesToHex(this.adapter.protocol.encodeConfig(this.roomConfig)),
      branchId: this.branchId,
      currentTick: this.currentTick,
      replayStreamHex: bytesToHex(replayStream),
      desync: this.consensus.getActiveDesync(),
      safeSpots: this.store.readSafeSpots(),
    };
  }

  public async stepAuthoritativeTicks(count = 1): Promise<number> {
    this.assertInitialized();
    const steps = Math.max(0, Math.min(2048, Math.trunc(count)));
    for (let i = 0; i < steps; i++) {
      this.closeNextTickSync();
    }
    if (this.hasUnpersistedQuietTick) {
      this.store.updateCurrentTick(this.currentTick);
      this.hasUnpersistedQuietTick = false;
    }
    return this.currentTick;
  }

  public async authenticateSessionToken(
    sessionToken: string,
  ): Promise<SocketAttachment | null> {
    if (this.disposed || !this.initialized) {
      return null;
    }
    const normalized = sessionToken.trim().toLowerCase();
    if (!HEX_TOKEN_RE.test(normalized)) {
      return null;
    }
    const candidateHash = await sha256TokenBytes(normalized);
    if (this.disposed || !this.initialized) {
      return null;
    }

    const playerRows = this.store.readPlayerAuthRows();
    for (let i = 0; i < playerRows.length; i++) {
      const row = playerRows[i];
      if (row === undefined) continue;
      if (timingSafeEqualBytes(candidateHash, row.tokenSha256)) {
        return {
          slot: row.slot,
          playerUid: row.playerUid,
          role: row.role,
        };
      }
    }

    const spectatorRow = this.store.findSpectatorByTokenHash(candidateHash);
    if (
      spectatorRow !== null &&
      timingSafeEqualBytes(candidateHash, spectatorRow.tokenSha256)
    ) {
      return {
        slot: 0,
        playerUid: spectatorRow.playerUid,
        role: 'spectator',
      };
    }

    return null;
  }

  /**
   * Supersede any prior open connection belonging to `identity.playerUid` before
   * registering a replacement peer connection.
   */
  public supersedeExistingPeersForUid(
    playerUid: string,
    excludePeer?: TPeer,
  ): void {
    this.peers.supersedeExistingPeersForUid(playerUid, excludePeer);
  }

  /**
   * Bind an already-authenticated peer connection to the room, persist its attachment,
   * send initial Welcome/Roster/Directory/Lobby/Rewind/Pending/Desync frames, and sync
   * the room metronome.
   */
  public attachAuthenticatedPeer(
    peer: TPeer,
    identity: SocketAttachment,
  ): void {
    if (!this.canAcceptAuthenticatedPeer(identity, undefined, peer)) {
      this.host.closePeer(peer, 1008, 'Room spectator capacity reached');
      return;
    }
    this.peers.attachPeer(peer, identity);
    this.peers.supersedeExistingPeersForUid(identity.playerUid, peer);

    const connectedMask = this.peers.getConnectedPlayerMask();
    const uploaderSlot = this.peers.getDesignatedUploaderSlot();
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);

    this.host.sendBinary(
      peer,
      this.adapter.protocol.encodeServerWelcomeFrame({
        slot: identity.slot,
        role: identity.role,
        paused: this.paused,
        ...(this.paused && this.pausedBySlot > 0
          ? { pausedBySlot: this.pausedBySlot }
          : {}),
        matchStatus: this.matchStatus,
        connectedMask,
        uploaderSlot,
        seed: this.seed,
        branchId: this.branchId,
        currentTick: this.currentTick,
        config: this.roomConfig,
      }),
      'reliable',
    );

    this.broadcastBinary(
      this.adapter.protocol.encodeServerPeerRosterFrame({
        connectedMask,
        uploaderSlot,
        playerCount,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
    );

    this.broadcastBinary(this.encodePlayerDirectoryFrameSync(connectedMask));
    this.lobby.onSocketConnected(peer, identity.slot);

    if (isActivePlayerAttachment(identity, playerCount)) {
      const connectTransition = this.peerLinkTracker.onConnect(
        identity.slot,
        this.nowMs(),
        this.isMatchInProgress(),
      );
      if (connectTransition !== null) {
        this.applyPeerLinkTransitionSync(connectTransition);
      }
    }

    if (this.rewindVote.hasActiveOnBranch(this.branchId)) {
      this.host.sendBinary(
        peer,
        this.adapter.protocol.encodeServerRewindProposalFrame(
          this.rewindVote.buildActivePayload(
            this.getConnectedPlayerCount(),
            connectedMask,
          ),
        ),
        'reliable',
      );
    }

    if (!this.shouldRunMetronome() && this.commandQueue.pendingCount > 0) {
      this.host.sendBinary(
        peer,
        this.encodePendingCommandsFrameSync(),
        'reliable',
      );
    }

    const activeDesync = this.consensus.getActiveDesync();
    if (activeDesync !== null && activeDesync.branchId === this.branchId) {
      this.host.sendBinary(
        peer,
        this.adapter.protocol.encodeServerDesyncAlertFrame({
          slotA: activeDesync.slotA,
          slotB: activeDesync.slotB,
          subsystem: activeDesync.subsystem,
          branchId: activeDesync.branchId,
          tick: activeDesync.tick,
          hashA: this.adapter.protocol.getDigestHashForSubsystem(
            activeDesync.hashesA,
            activeDesync.subsystem,
          ),
          hashB: this.adapter.protocol.getDigestHashForSubsystem(
            activeDesync.hashesB,
            activeDesync.subsystem,
          ),
        }),
        'reliable',
      );
    }

    this.syncMetronome();
  }

  public handlePeerMessage(
    peer: TPeer,
    message: ArrayBuffer | Uint8Array | string,
    _delivery: FrameDeliveryMode = 'reliable',
  ): void {
    if (this.disposed || !this.initialized) {
      return;
    }
    this.quota?.recordWsMessage();
    if (typeof message === 'string') {
      if (message === this.adapter.protocol.keepalivePing) {
        this.host.sendText(peer, this.adapter.protocol.keepalivePong);
      }
      return;
    }

    const attachment = this.peers.readPeerAttachment(peer);
    if (attachment === null) {
      this.host.sendBinary(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Missing WebSocket attachment',
        ),
        'reliable',
      );
      return;
    }

    const bytes = coerceBinaryPayload(message);
    if (bytes === null) {
      this.host.sendBinary(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_BAD_FRAME,
          'Unsupported binary frame payload',
        ),
        'reliable',
      );
      return;
    }
    const frameTag = bytes[0] ?? 0;
    let snapshotQuotaAlreadyConsumed = false;

    if (frameTag === WS_C2S_SNAPSHOT_UPLOAD_LZ4) {
      if (
        !this.requirePlayerRole(
          peer,
          attachment,
          'Spectators cannot upload snapshots',
        )
      ) {
        return;
      }
      if (this.lobby.inLobby) {
        this.host.sendBinary(
          peer,
          this.adapter.protocol.encodeServerErrorFrame(
            WS_ERR_INVALID_LOBBY,
            'Cannot upload snapshots before match starts',
          ),
          'reliable',
        );
        return;
      }
      if (bytes.byteLength > 17) {
        const hdrView = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        const preflight = this.consensus.preflightSnapshotUploadHeader(
          attachment.slot,
          hdrView.getUint32(1, true),
          hdrView.getUint32(5, true),
        );
        if (!preflight.accepted) {
          if (
            preflight.reason !== undefined &&
            preflight.reason !== 'stale_branch'
          ) {
            this.host.sendBinary(
              peer,
              this.adapter.protocol.encodeServerErrorFrame(
                WS_ERR_INVALID_SNAPSHOT,
                preflight.reason,
              ),
              'reliable',
            );
          }
          return;
        }
        snapshotQuotaAlreadyConsumed = true;
      }
    } else if (frameTag === WS_C2S_SNAPSHOT_UPLOAD_CHUNK) {
      if (
        !this.requirePlayerRole(
          peer,
          attachment,
          'Spectators cannot upload snapshots',
        )
      ) {
        return;
      }
      if (this.lobby.inLobby) {
        this.host.sendBinary(
          peer,
          this.adapter.protocol.encodeServerErrorFrame(
            WS_ERR_INVALID_LOBBY,
            'Cannot upload snapshots before match starts',
          ),
          'reliable',
        );
        return;
      }
      if (bytes.byteLength > 26) {
        const hdrView = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        const preflight = this.consensus.preflightSnapshotUploadChunkHeader(
          attachment.slot,
          hdrView.getUint32(2, true),
          hdrView.getUint32(6, true),
          hdrView.getUint32(14, true),
          hdrView.getUint32(18, true),
          hdrView.getUint16(22, true),
          hdrView.getUint16(24, true),
        );
        if (!preflight.accepted) {
          if (
            preflight.reason !== undefined &&
            preflight.reason !== 'stale_branch'
          ) {
            this.host.sendBinary(
              peer,
              this.adapter.protocol.encodeServerErrorFrame(
                WS_ERR_INVALID_SNAPSHOT,
                preflight.reason,
              ),
              'reliable',
            );
          }
          return;
        }
        snapshotQuotaAlreadyConsumed = hdrView.getUint16(22, true) === 0;
      }
    }

    let tagged;
    try {
      tagged = this.adapter.protocol.decodeClientWsFrameTagged(
        bytes,
        this.roomConfig,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        frameTag === WS_C2S_COMMANDS && msg.includes('disallowed')
          ? WS_ERR_DISALLOWED_CMD
          : WS_ERR_BAD_FRAME;
      this.host.sendBinary(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(code, msg),
        'reliable',
      );
      return;
    }

    if (tagged.kind === 'custom') {
      if (this.adapter.handleCustomFrame === undefined) {
        this.host.sendBinary(
          peer,
          this.adapter.protocol.encodeServerErrorFrame(
            WS_ERR_BAD_FRAME,
            `Unsupported custom client frame opcode: 0x${tagged.opcode.toString(16)}`,
          ),
          'reliable',
        );
        return;
      }
      const customCtx: RoomCustomFrameContext<TConfig, TMatchStatus, TPeer> = {
        peer,
        attachment,
        roomId: this.roomIdLabel,
        seed: this.seed,
        config: this.roomConfig,
        branchId: this.branchId,
        currentTick: this.currentTick,
        paused: this.paused,
        matchStatus: this.matchStatus,
        endedMatchContinueEnabled: this.endedMatchContinueEnabled,
        hasActiveDesync: this.consensus.getActiveDesync() !== null,
        requirePlayerRole: (unauthorizedMessage) =>
          this.requirePlayerRole(peer, attachment, unauthorizedMessage),
        sendBinary: (targetPeer, payload, delivery) =>
          this.host.sendBinary(targetPeer, payload, delivery ?? 'reliable'),
        sendError: (errorCode, errorMessage) =>
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(errorCode, errorMessage),
            'reliable',
          ),
        broadcastBinary: (payload, excludePeer, delivery) =>
          this.broadcastBinary(payload, excludePeer, delivery),
        setPausedStateSync: (nextPaused, actorSlot) =>
          this.setPausedStateSync(nextPaused, actorSlot),
        enableEndedMatchContinueSync: (actorSlot) => {
          if (
            this.consensus.getActiveDesync() !== null ||
            this.matchStatus === this.adapter.activeMatchStatus
          ) {
            return;
          }
          this.endedMatchContinueEnabled = true;
          this.setPausedStateSync(false, actorSlot);
        },
        resetRoomSync: (input) => this.resetRoomMatchSync(input),
      };
      try {
        this.adapter.handleCustomFrame(tagged.frame, customCtx);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.host.sendBinary(
          peer,
          this.adapter.protocol.encodeServerErrorFrame(WS_ERR_BAD_FRAME, msg),
          'reliable',
        );
      }
      return;
    }

    const decoded = tagged.frame;
    switch (decoded.type) {
      case 'commands': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot enqueue simulation commands',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
            'reliable',
          );
          return;
        }
        if (decoded.packet.branchId !== this.branchId) {
          return;
        }
        try {
          this.enqueueAuthoritativeCommandsSync(
            attachment.slot,
            decoded.packet.commands,
            undefined,
            decoded.packet.tick,
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('disallowed')
            ? WS_ERR_DISALLOWED_CMD
            : WS_ERR_BAD_FRAME;
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(code, msg),
            'reliable',
          );
          return;
        }
        this.recordPeerLinkActivitySync(attachment.slot);
        this.syncMetronome();
        return;
      }

      case 'heartbeat': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot report simulation heartbeats',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
            'reliable',
          );
          return;
        }
        if (
          decoded.branchId !== this.branchId ||
          decoded.tick > this.currentTick
        ) {
          return;
        }
        const hbWindowTicks = Math.max(
          128,
          resolveLockstepTickIntervals(this.resolveRoomTickHz())
            .snapshotUploadIntervalTicks,
        );
        const minHeartbeatTick =
          this.currentTick > hbWindowTicks
            ? (this.currentTick - hbWindowTicks) >>> 0
            : 0;
        if (decoded.tick < minHeartbeatTick) {
          return;
        }
        if (!this.consensus.consumeHeartbeatQuota(attachment.slot)) {
          return;
        }
        this.consensus.handlePeerHeartbeatSync(
          attachment.slot,
          decoded.tick,
          decoded.hashes,
          decoded.matchStatus,
          decoded.snapshotSha256,
        );
        this.recordPeerLinkActivitySync(
          attachment.slot,
          Math.max(0, this.currentTick - decoded.tick),
        );
        return;
      }

      case 'snapshotUpload': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot upload snapshots',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Cannot upload snapshots before match starts',
            ),
            'reliable',
          );
          return;
        }
        const res = this.consensus.acceptPeerSnapshotSync(
          attachment.slot,
          decoded.branchId,
          decoded.tick,
          decoded.rootHash,
          decoded.stateBlob,
          snapshotQuotaAlreadyConsumed,
        );
        if (res.accepted) {
          this.recordPeerLinkActivitySync(attachment.slot);
        } else if (res.reason !== undefined && res.reason !== 'stale_branch') {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_SNAPSHOT,
              res.reason,
            ),
            'reliable',
          );
        }
        return;
      }

      case 'snapshotUploadChunk': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot upload snapshots',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Cannot upload snapshots before match starts',
            ),
            'reliable',
          );
          return;
        }
        const res = this.consensus.acceptPeerSnapshotChunkSync(
          attachment.slot,
          decoded,
          snapshotQuotaAlreadyConsumed,
        );
        if (res.accepted) {
          this.recordPeerLinkActivitySync(attachment.slot);
        } else if (res.reason !== undefined && res.reason !== 'stale_branch') {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_SNAPSHOT,
              res.reason,
            ),
            'reliable',
          );
        }
        return;
      }

      case 'pause': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot toggle pause',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
            'reliable',
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        if (!decoded.paused && this.consensus.getActiveDesync() !== null) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Room is halted due to desync; rewind to recover',
            ),
            'reliable',
          );
          return;
        }
        if (
          !decoded.paused &&
          this.matchStatus !== this.adapter.activeMatchStatus &&
          !this.endedMatchContinueEnabled
        ) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Match has ended; continue in sandbox or reset to unpause',
            ),
            'reliable',
          );
          return;
        }
        if (decoded.paused === this.paused) {
          return;
        }
        if (
          !this.consumeControlFrameQuota(
            'pause',
            attachment.playerUid,
            this.nowMs(),
            CONTROL_FRAME_RATE_LIMIT_MAX,
          )
        ) {
          return;
        }
        this.setPausedStateSync(decoded.paused, attachment.slot);
        return;
      }

      case 'rewindVote': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot vote to rewind',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Cannot rewind before match starts',
            ),
            'reliable',
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        const connectedMask = this.peers.getConnectedPlayerMask();
        if (
          this.rewindVote.isDuplicateVote({
            voterSlot: attachment.slot,
            branchId: decoded.branchId,
            currentBranchId: this.branchId,
            rawTargetTick: decoded.targetTick,
            currentTick: this.currentTick,
            connectedPlayerCount: countMaskBits(connectedMask),
            connectedPlayerMask: connectedMask,
            ...(decoded.pause !== undefined ? { pause: decoded.pause } : {}),
            ...(decoded.reason !== undefined ? { reason: decoded.reason } : {}),
          })
        ) {
          return;
        }
        if (
          !this.consumeControlFrameQuota(
            'rewindVote',
            attachment.playerUid,
            this.nowMs(),
            CONTROL_FRAME_RATE_LIMIT_MAX,
          )
        ) {
          return;
        }
        try {
          this.processRewindVoteSync(
            attachment.slot,
            decoded.branchId,
            decoded.targetTick,
            decoded.pause,
            decoded.reason,
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_REWIND,
              msg,
            ),
            'reliable',
          );
        }
        return;
      }

      case 'rewindCancel': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot cancel or decline rewinds',
          )
        ) {
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        this.processRewindCancelSync(attachment.slot, decoded.branchId);
        return;
      }

      case 'dismissSafeSpot': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot dismiss Safe-Spots',
          )
        ) {
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        if (
          !this.consumeControlFrameQuota(
            'dismissSafeSpot',
            attachment.playerUid,
            this.nowMs(),
            SAFE_SPOT_DISMISS_RATE_LIMIT_MAX,
          )
        ) {
          return;
        }
        this.dismissSafeSpotSync(decoded.safeSpotId);
        return;
      }

      case 'lobbyReady': {
        this.lobby.handleReadyFrame(peer, attachment, decoded.branchId, decoded.ready);
        return;
      }

      case 'lobbyConfig': {
        this.lobby.handleConfigFrame(
          peer,
          attachment,
          decoded.branchId,
          decoded.seed,
          decoded.config,
        );
        return;
      }

      case 'lobbyStart': {
        this.lobby.handleStartFrame(peer, attachment, decoded.branchId);
        return;
      }

      case 'returnToLobby': {
        this.lobby.handleReturnToLobbyFrame(peer, attachment, decoded.branchId);
        return;
      }

      case 'clockPing': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot send clock pings',
          )
        ) {
          return;
        }
        if (!this.shouldRunMetronome() || decoded.branchId !== this.branchId) {
          return;
        }
        this.recordPeerLinkActivitySync(attachment.slot);
        const now = this.nowMs();
        const lastPingMs = this.lastClockPingByUid.get(attachment.playerUid);
        if (lastPingMs !== undefined && now - lastPingMs < CLOCK_PING_COOLDOWN_MS) {
          return;
        }
        if (this.lastClockPingByUid.size >= 128) {
          for (const [uid, ts] of this.lastClockPingByUid) {
            if (now - ts >= CLOCK_PING_COOLDOWN_MS) {
              this.lastClockPingByUid.delete(uid);
            }
          }
        }
        this.lastClockPingByUid.set(attachment.playerUid, now);
        this.host.sendBinary(
          peer,
          this.adapter.protocol.encodeServerClockPongFrame({
            branchId: this.branchId,
            seq: decoded.seq,
            clientSendMs: decoded.clientSendMs,
            serverTick: this.currentTick,
          }),
          'reliable',
        );
        return;
      }

      case 'rtcSignal': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot relay WebRTC signaling',
          )
        ) {
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        const playerCount = this.adapter.getPlayerCount(this.roomConfig);
        if (decoded.toSlot < 1 || decoded.toSlot > playerCount) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              `Invalid rtcSignal target slot: ${decoded.toSlot}`,
            ),
            'reliable',
          );
          return;
        }
        if (decoded.toSlot === attachment.slot) {
          this.host.sendBinary(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Cannot relay WebRTC signaling to self',
            ),
            'reliable',
          );
          return;
        }
        if (!this.consumeRtcSignalQuota(attachment.playerUid, this.nowMs())) {
          return;
        }
        const targetPeer = this.peers.findOpenPeerBySlot(decoded.toSlot);
        if (targetPeer === null) {
          return;
        }
        this.host.sendBinary(
          targetPeer,
          this.adapter.protocol.encodeServerRtcSignalFrame({
            branchId: this.branchId,
            fromSlot: attachment.slot,
            signalKind: decoded.signalKind,
            payload: decoded.payload,
          }),
          'reliable',
        );
        return;
      }
    }
  }

  public handlePeerClose(
    peer: TPeer,
    code: number,
    reason: string,
  ): void {
    if (this.disposed) {
      return;
    }
    const attachment = this.peers.readPeerAttachment(peer);
    const wasSuperseded = this.peers.consumeSuperseded(peer);
    this.peers.clearPeerAttachment(peer);

    this.host.closePeer(peer, code, reason);

    if (!this.initialized) {
      this.metronome.stop(false);
      return;
    }
    if (wasSuperseded) {
      return;
    }

    if (attachment !== null && attachment.slot >= 1) {
      this.consensus.clearPendingChunkUpload(attachment.slot);
      this.adapter.onPeerDisconnect?.({
        peer,
        slot: attachment.slot,
        config: this.roomConfig,
        branchId: this.branchId,
        currentTick: this.currentTick,
        broadcastBinary: (bytes, excludePeer, delivery) =>
          this.broadcastBinary(bytes, excludePeer, delivery),
      });

      const rewindOutcome = this.rewindVote.onPlayerDisconnect({
        disconnectedSlot: attachment.slot,
        currentBranchId: this.branchId,
        remainingPlayerCount: this.peers.getConnectedPlayerCount(peer),
        remainingPlayerMask: this.peers.getConnectedPlayerMask(peer),
      });
      this.applyRewindVoteOutcomeSync(rewindOutcome, peer);

      if (this.lobby.inLobby) {
        this.lobby.onPlayerDisconnect(attachment.slot, peer);
      } else {
        const safeSpotId = this.store.insertSafeSpotAndPrune(
          this.branchId,
          this.currentTick,
          formatDisconnectSafeSpotReason(attachment.slot),
          this.nowMs(),
        );
        this.broadcastBinary(
          this.adapter.protocol.encodeServerSafeSpotFrame({
            disconnectedSlot: attachment.slot,
            safeSpotId,
            branchId: this.branchId,
            tick: this.currentTick,
          }),
          peer,
        );
      }

      const disconnectPlayerCount = this.adapter.getPlayerCount(this.roomConfig);
      if (isActivePlayerAttachment(attachment, disconnectPlayerCount)) {
        const disconnectTransition = this.peerLinkTracker.onDisconnect(
          attachment.slot,
          this.nowMs(),
          this.isMatchInProgress(),
        );
        if (disconnectTransition !== null) {
          this.applyPeerLinkTransitionSync(disconnectTransition, peer);
        }
      }
    }

    const connectedMask = this.peers.getConnectedPlayerMask(peer);
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    if (playerCount <= 1 && countMaskBits(connectedMask) === 1) {
      this.store.promoteSoleSurvivorSnapshots(connectedMask);
    }
    const uploaderSlot = this.peers.getDesignatedUploaderSlot(peer);
    this.broadcastBinary(
      this.adapter.protocol.encodeServerPeerRosterFrame({
        connectedMask,
        uploaderSlot,
        playerCount,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
      peer,
    );
    if (attachment !== null) {
      this.broadcastBinary(
        this.encodePlayerDirectoryFrameSync(connectedMask, peer),
        peer,
      );
    }

    this.syncMetronome(peer);
  }

  public setPausedStateSync(
    nextPaused: boolean,
    actorSlot: number,
    excludePeer?: TPeer,
  ): void {
    if (
      !nextPaused &&
      (this.consensus.getActiveDesync() !== null ||
        (this.matchStatus !== this.adapter.activeMatchStatus &&
          !this.endedMatchContinueEnabled))
    ) {
      return;
    }
    this.paused = nextPaused;
    this.pausedBySlot = resolvePausedBySlot(
      nextPaused,
      actorSlot,
      this.adapter.protocol.maxPlayers,
    );
    if (nextPaused) {
      this.commandQueue.drainFutureIntoPending(
        (this.currentTick + 1) >>> 0,
        this.roomConfig,
      );
    }
    this.syncMetronome(excludePeer, false);
    this.persistRoomMetaSync();
    this.broadcastBinary(
      this.adapter.protocol.encodeServerPauseStateFrame({
        paused: this.paused,
        matchStatus: this.matchStatus,
        actorSlot,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
      excludePeer,
    );
    if (this.paused && this.commandQueue.pendingCount > 0) {
      this.broadcastPendingCommandsSync(excludePeer);
    }
  }

  public resetRoomMatchSync(input: {
    readonly actorSlot: number;
    readonly seed: number;
    readonly config: TConfig;
    readonly paused: boolean;
    readonly enterLobby?: boolean;
  }): void {
    this.assertValidRoomPlayerCount(input.config);
    const enterLobby = input.enterLobby === true;
    const nextSeed =
      (input.seed >>> 0) !== 0 ? input.seed >>> 0 : generateSeedU32();
    const nextBranchId = (this.branchId + 1) >>> 0;
    const nextPaused = enterLobby ? true : input.paused;
    const nextPausedBySlot = enterLobby
      ? 0
      : resolvePausedBySlot(
          nextPaused,
          input.actorSlot,
          this.adapter.protocol.maxPlayers,
        );
    const nextConfigBlob = this.adapter.protocol.encodeConfig(input.config);
    const activeStatus = this.adapter.activeMatchStatus;

    this.lobby.clearCountdownTimer();
    this.store.transactionSync(() => {
      this.store.applyRoomReset({
        seed: nextSeed,
        configBlob: nextConfigBlob,
        nextBranchId,
        paused: nextPaused,
        pausedBySlot: nextPausedBySlot,
        matchStatus: activeStatus,
        enterLobby,
      });
    });

    this.seed = nextSeed;
    this.roomConfig = input.config;
    this.branchId = nextBranchId;
    this.currentTick = 0;
    this.hasUnpersistedQuietTick = false;
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = activeStatus;
    this.endedMatchContinueEnabled = false;
    this.lobby.resetState(enterLobby);
    this.commandQueue.clear();
    this.rewindVote.clear();
    this.consensus.resetForNewBranch();
    this.adapter.onRoomReset?.(input.config);
    const shouldRun = this.shouldRunMetronome();
    this.peerLinkTracker.reset(
      this.peers.getConnectedPlayerMask(),
      this.adapter.protocol.maxPlayers,
      this.nowMs(),
      shouldRun,
    );

    // Restart metronome if needed so any tickHz change takes effect immediately
    this.metronome.restart(shouldRun, false);

    this.broadcastBinary(
      this.adapter.protocol.encodeServerRoomResetFrame({
        actorSlot: input.actorSlot,
        paused: this.paused,
        seed: this.seed,
        branchId: this.branchId,
        config: this.roomConfig,
      }),
    );
    if (enterLobby) {
      this.broadcastBinary(this.lobby.encodeStateFrame());
    }
  }

  public sendBinarySafe(
    peer: TPeer,
    bytes: Uint8Array,
    delivery: FrameDeliveryMode = 'reliable',
  ): void {
    this.peers.sendBinary(peer, bytes, delivery);
  }

  public broadcastBinary(
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery: FrameDeliveryMode = 'reliable',
  ): void {
    this.peers.broadcastBinary(bytes, excludePeer, delivery);
  }

  // --- Internal Synchronous Room Coordination Helpers ---

  private resolveRoomTickHz(config: TConfig = this.roomConfig): number {
    return validateTickHz(
      config.tickHz ?? this.adapter.defaultTickHz ?? DEFAULT_TICK_HZ,
    );
  }

  private resolveMetaPersistIntervalTicks(): number {
    if (this.adapter.metaPersistIntervalTicks !== undefined) {
      return Math.max(1, Math.trunc(this.adapter.metaPersistIntervalTicks));
    }
    return resolveLockstepTickIntervals(this.resolveRoomTickHz())
      .metaPersistIntervalTicks;
  }

  private assertValidRoomPlayerCount(config: TConfig): number {
    const count = this.adapter.getPlayerCount(config);
    const maxPlayers = this.adapter.protocol.maxPlayers;
    if (!Number.isInteger(count) || count < 1 || count > maxPlayers) {
      throw new RangeError(
        `Invalid room playerCount ${count} (expected integer in 1..${maxPlayers})`,
      );
    }
    return count;
  }

  private decodeStoredMatchStatus(raw: number): TMatchStatus {
    return this.adapter.protocol.isValidMatchStatus(raw)
      ? raw
      : this.adapter.activeMatchStatus;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw Object.assign(createRoomCapacityLimitedError('Room unavailable'), {
        retryAfterSeconds: 60,
      });
    }
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw createRoomNotInitializedError();
    }
  }

  private nowMs(): number {
    if (this.nowMsOverride !== undefined) {
      return this.nowMsOverride();
    }
    return this.adapter.nowMs !== undefined ? this.adapter.nowMs() : Date.now();
  }

  private requirePlayerRole(
    peer: TPeer,
    attachment: SocketAttachment,
    unauthorizedMessage: string,
  ): boolean {
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    if (!isActivePlayerAttachment(attachment, playerCount)) {
      this.host.sendBinary(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_UNAUTHORIZED,
          unauthorizedMessage,
        ),
        'reliable',
      );
      return false;
    }
    return true;
  }

  private buildJoinResponse(
    roomId: string,
    slot: number,
    playerUid: string,
    sessionToken: string,
    role: RoomRole,
  ): JoinRoomResponse<TMatchStatus> {
    return {
      roomId,
      slot,
      playerUid,
      sessionToken,
      role,
      simVersion: this.simVersion,
      seed: this.seed,
      configHex: bytesToHex(this.adapter.protocol.encodeConfig(this.roomConfig)),
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      matchStatus: this.matchStatus,
      ...(this.lobby.inLobby ? { inLobby: true } : {}),
      snapshotUploadCompressions: ['lz4'],
      maxSnapshotBytes: this.maxSnapshotBytes,
      snapshotUploadChunkBytes: NET_TUNING.snapshotUploadChunkBytes,
    };
  }

  private consumeRtcSignalQuota(playerUid: string, nowMs: number): boolean {
    const cutoff = nowMs - RTC_SIGNAL_RATE_LIMIT_WINDOW_MS;
    let timestamps = this.rtcSignalTimestampsByUid.get(playerUid);
    if (timestamps === undefined) {
      if (this.rtcSignalTimestampsByUid.size >= 32) {
        for (const [uid, list] of this.rtcSignalTimestampsByUid) {
          const newest = list[list.length - 1];
          if (newest === undefined || newest <= cutoff) {
            this.rtcSignalTimestampsByUid.delete(uid);
          }
        }
      }
      timestamps = [];
      this.rtcSignalTimestampsByUid.set(playerUid, timestamps);
    }
    let dropCount = 0;
    while (
      dropCount < timestamps.length &&
      (timestamps[dropCount] ?? 0) <= cutoff
    ) {
      dropCount++;
    }
    if (dropCount > 0) {
      timestamps.splice(0, dropCount);
    }
    if (timestamps.length >= RTC_SIGNAL_RATE_LIMIT_MAX) {
      return false;
    }
    timestamps.push(nowMs);
    return true;
  }

  private consumeControlFrameQuota(
    actionKey: string,
    playerUid: string,
    nowMs: number,
    maxPerWindow: number,
  ): boolean {
    const cutoff = nowMs - CONTROL_FRAME_RATE_LIMIT_WINDOW_MS;
    const compositeKey = `${actionKey}:${playerUid}`;
    let timestamps = this.controlFrameTimestampsByKey.get(compositeKey);
    if (timestamps === undefined) {
      if (this.controlFrameTimestampsByKey.size >= 128) {
        for (const [key, list] of this.controlFrameTimestampsByKey) {
          const newest = list[list.length - 1];
          if (newest === undefined || newest <= cutoff) {
            this.controlFrameTimestampsByKey.delete(key);
          }
        }
      }
      timestamps = [];
      this.controlFrameTimestampsByKey.set(compositeKey, timestamps);
    }
    let dropCount = 0;
    while (
      dropCount < timestamps.length &&
      (timestamps[dropCount] ?? 0) <= cutoff
    ) {
      dropCount++;
    }
    if (dropCount > 0) {
      timestamps.splice(0, dropCount);
    }
    if (timestamps.length >= maxPerWindow) {
      return false;
    }
    timestamps.push(nowMs);
    return true;
  }

  private readPlayerProfilesSync(connectedMask: number): RoomPlayerProfile[] {
    return this.store.readPlayerProfiles(
      this.adapter.getPlayerCount(this.roomConfig),
      connectedMask,
    );
  }

  private encodePlayerDirectoryFrameSync(
    connectedMask: number,
    excludePeer?: TPeer,
  ): Uint8Array {
    return this.adapter.protocol.encodeServerPlayerDirectoryFrame({
      branchId: this.branchId,
      playerCount: this.adapter.getPlayerCount(this.roomConfig),
      spectatorCount: Math.min(255, this.peers.getConnectedSpectatorCount(excludePeer)),
      players: this.readPlayerProfilesSync(connectedMask),
    });
  }

  private getCanonicalPendingCommandsSync(): TCmd[] {
    return this.commandQueue.getCanonicalPending((this.currentTick + 1) >>> 0);
  }

  private encodePendingCommandsFrameSync(): Uint8Array {
    const targetTick = (this.currentTick + 1) >>> 0;
    return this.adapter.protocol.encodeServerPendingCommandsFrame(
      {
        branchId: this.branchId,
        tick: targetTick,
        commands: this.getCanonicalPendingCommandsSync(),
      },
      this.roomConfig,
    );
  }

  private broadcastPendingCommandsSync(excludePeer?: TPeer): void {
    this.broadcastBinary(this.encodePendingCommandsFrameSync(), excludePeer);
  }

  private enqueueAuthoritativeCommandsSync(
    playerSlot: number,
    commands: readonly TCmd[],
    excludePeer?: TPeer,
    requestedTick?: number,
  ): void {
    const isPausedQueue = !this.shouldRunMetronome(excludePeer);
    const res = this.commandQueue.enqueue({
      playerSlot,
      commands,
      currentTick: this.currentTick,
      isPausedQueue,
      config: this.roomConfig,
      requestedTick,
    });
    if (res.kind === 'paused_ready') {
      const pendingFrame = this.adapter.protocol.encodeServerPendingCommandsFrame(
        {
          branchId: this.branchId,
          tick: res.targetTick,
          commands: res.commands,
        },
        this.roomConfig,
      );
      this.store.updatePendingCommandsBlob(res.pendingBlob);
      res.commit();
      this.broadcastBinary(pendingFrame, excludePeer);
    }
  }

  private closeNextTickSync(): void {
    const closedTick = (this.currentTick + 1) >>> 0;
    const commandsForTick = this.commandQueue.peekClosedTickCommands(closedTick);

    const { frame, commandsBlob } = this.adapter.protocol.encodeServerTickFrame(
      this.branchId,
      closedTick,
      commandsForTick,
      this.roomConfig,
    );

    const metaInterval = this.resolveMetaPersistIntervalTicks();
    const shouldPersistMetaTick = closedTick % metaInterval === 0;
    if (commandsForTick.length > 0) {
      this.store.transactionSync(() => {
        this.store.insertTickCommandsAndClearPending(closedTick, commandsBlob);
      });
      this.hasUnpersistedQuietTick = false;
    } else if (shouldPersistMetaTick) {
      this.store.updateCurrentTick(closedTick);
      this.hasUnpersistedQuietTick = false;
    } else if (!this.hasUnpersistedQuietTick) {
      this.store.markTickDirty();
      this.hasUnpersistedQuietTick = true;
    }

    this.currentTick = closedTick;
    this.commandQueue.advanceAfterTickClosed(closedTick);
    this.broadcastBinary(frame);

    if (this.isMatchInProgress() && !this.paused) {
      const transitions = this.peerLinkTracker.sweep(
        this.nowMs(),
        this.peers.getConnectedPlayerMask(),
      );
      for (let i = 0; i < transitions.length; i++) {
        const transition = transitions[i];
        if (transition !== undefined) {
          this.applyPeerLinkTransitionSync(transition);
        }
      }
    }
  }

  private isMatchInProgress(): boolean {
    if (
      !this.initialized ||
      this.lobby.inLobby ||
      this.consensus.getActiveDesync() !== null
    ) {
      return false;
    }
    return (
      this.matchStatus === this.adapter.activeMatchStatus ||
      this.endedMatchContinueEnabled
    );
  }

  private resolvePeerLinkPolicy(): PeerLinkRoomPolicy {
    return this.adapter.peerLinkPolicy ?? DEFAULT_PEER_LINK_POLICY;
  }

  private recordPeerLinkActivitySync(
    slot: number,
    heartbeatLagTicks?: number,
  ): void {
    const transition = this.peerLinkTracker.recordActivity(
      slot,
      this.nowMs(),
      this.isMatchInProgress(),
      heartbeatLagTicks,
    );
    if (transition !== null) {
      this.applyPeerLinkTransitionSync(transition);
    }
  }

  private applyPeerLinkTransitionSync(
    transition: PeerLinkTransition,
    excludePeer?: TPeer,
  ): void {
    if (!this.isMatchInProgress()) {
      return;
    }

    const hook = this.adapter.onPeerLinkTransition;
    if (hook !== undefined) {
      try {
        const returned = hook.call(
          this.adapter,
          transition.slot,
          transition.nextStatus,
          this.currentTick,
          this.roomConfig,
        );
        if (returned !== null && returned.length > 0) {
          this.enqueueAuthoritativeCommandsSync(
            transition.slot,
            returned,
            excludePeer,
          );
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[LockstepRoomCore] onPeerLinkTransition rejected for slot ${transition.slot} (${transition.nextStatus}): ${msg}`,
        );
      }
    }

    const policy = this.resolvePeerLinkPolicy();
    if (
      policy === 'pause' &&
      !this.paused &&
      (transition.nextStatus === 'stalled' ||
        transition.nextStatus === 'disconnected')
    ) {
      this.setPausedStateSync(true, 0, excludePeer);
    }
  }

  private shouldRunMetronome(excludePeer?: TPeer): boolean {
    if (
      !this.initialized ||
      this.lobby.inLobby ||
      this.paused ||
      this.consensus.getActiveDesync() !== null
    ) {
      return false;
    }
    if (
      this.matchStatus !== this.adapter.activeMatchStatus &&
      !this.endedMatchContinueEnabled
    ) {
      return false;
    }
    return this.getConnectedPlayerCount(excludePeer) > 0;
  }

  private syncMetronome(excludePeer?: TPeer, persistMetaOnStop = true): void {
    const running = this.shouldRunMetronome(excludePeer);
    this.peerLinkTracker.setActiveTicking(running, this.nowMs());
    this.metronome.sync(running, persistMetaOnStop);
  }

  private persistRoomMetaSync(): void {
    const nextTick = (this.currentTick + 1) >>> 0;
    if (!this.shouldRunMetronome() && this.commandQueue.hasScheduledFuture) {
      this.commandQueue.drainFutureIntoPending(nextTick, this.roomConfig);
    }
    const pendingBlob = this.commandQueue.encodePendingBlob(
      nextTick,
      this.roomConfig,
    );
    this.store.updateRoomMeta({
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      pausedBySlot: this.paused ? this.pausedBySlot : 0,
      matchStatus: this.matchStatus,
      sandboxContinue: this.endedMatchContinueEnabled,
      pendingCommandsBlob: pendingBlob,
      inLobby: this.lobby.inLobby,
      lobbyReadyMask: this.lobby.readyMask,
      lobbyLaunchAtMs: this.lobby.launchAtMs,
    });
    this.hasUnpersistedQuietTick = false;
  }

  private persistRewindProposalSync(): void {
    if (!this.initialized) return;
    const row = this.rewindVote.toStorageRow();
    if (row === null) {
      this.store.clearRewindProposal();
      return;
    }
    this.store.upsertRewindProposal(row);
  }

  private applyRewindVoteOutcomeSync(
    outcome: RewindVoteOutcome,
    excludePeer?: TPeer,
  ): void {
    switch (outcome.kind) {
      case 'noop':
        return;
      case 'updated':
        this.persistRewindProposalSync();
        this.broadcastBinary(
          this.adapter.protocol.encodeServerRewindProposalFrame(
            outcome.proposalPayload,
          ),
          excludePeer,
        );
        return;
      case 'cancelled':
        this.persistRewindProposalSync();
        if (outcome.shouldBroadcast) {
          this.broadcastBinary(
            this.adapter.protocol.encodeServerRewindProposalFrame(
              outcome.proposalPayload,
            ),
            excludePeer,
          );
        }
        return;
      case 'commit':
        this.commitRewindSync(
          outcome.targetTick,
          outcome.nextPaused,
          outcome.actorSlot,
          excludePeer,
        );
        return;
    }
  }

  private processRewindVoteSync(
    voterSlot: number,
    branchId: number,
    rawTargetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): void {
    const connectedMask = this.peers.getConnectedPlayerMask();
    const outcome = this.rewindVote.recordVote({
      voterSlot,
      branchId,
      currentBranchId: this.branchId,
      rawTargetTick,
      currentTick: this.currentTick,
      connectedPlayerCount: countMaskBits(connectedMask),
      connectedPlayerMask: connectedMask,
      ...(pause !== undefined ? { pause } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.applyRewindVoteOutcomeSync(outcome);
  }

  private processRewindCancelSync(actorSlot: number, branchId: number): void {
    const outcome = this.rewindVote.recordCancelOrDecline({
      actorSlot,
      branchId,
      currentBranchId: this.branchId,
      connectedPlayerCount: this.peers.getConnectedPlayerCount(),
      connectedPlayerMask: this.peers.getConnectedPlayerMask(),
    });
    this.applyRewindVoteOutcomeSync(outcome);
  }

  private dismissSafeSpotSync(safeSpotId: number): void {
    const cleanId = safeSpotId >>> 0;
    if (!this.store.deleteSafeSpot(cleanId)) {
      return;
    }
    this.broadcastBinary(
      this.adapter.protocol.encodeServerSafeSpotDismissedFrame({
        branchId: this.branchId,
        safeSpotId: cleanId,
      }),
    );
  }

  private commitRewindSync(
    targetTick: number,
    nextPaused: boolean,
    actorSlot: number,
    excludePeer?: TPeer,
  ): number {
    const nextBranchId = (this.branchId + 1) >>> 0;
    const nextPausedBySlot = resolvePausedBySlot(
      nextPaused,
      actorSlot,
      this.adapter.protocol.maxPlayers,
    );
    const activeStatus = this.adapter.activeMatchStatus;

    this.store.transactionSync(() => {
      this.store.applyRewindCommit({
        nextBranchId,
        targetTick,
        paused: nextPaused,
        pausedBySlot: nextPausedBySlot,
        matchStatus: activeStatus,
      });
    });

    this.branchId = nextBranchId;
    this.currentTick = targetTick;
    this.hasUnpersistedQuietTick = false;
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = activeStatus;
    this.endedMatchContinueEnabled = false;
    this.commandQueue.clear();
    this.rewindVote.clear();
    this.consensus.resetForNewBranch();
    this.peerLinkTracker.onRewind(
      this.nowMs(),
      this.shouldRunMetronome(excludePeer),
    );

    this.syncMetronome(excludePeer, false);

    this.broadcastBinary(
      this.adapter.protocol.encodeServerRemoteBranchFrame({
        paused: this.paused,
        actorSlot,
        branchId: this.branchId,
        targetTick: this.currentTick,
      }),
      excludePeer,
    );

    return nextBranchId;
  }

  private readCatchupBundleSync(
    options: CatchupQueryOptions,
  ): RoomCatchupBundle<TConfig, TCmd, TMatchStatus> {
    const snapshot: RoomSnapshotRecord | null =
      options.ignoreSnapshots !== true && options.fromTick !== 0
        ? this.store.readLatestVerifiedSnapshot(this.currentTick)
        : null;

    const startAfterTick =
      options.fromTick !== undefined
        ? Math.max(0, options.fromTick - 1)
        : snapshot !== null
          ? snapshot.tick
          : 0;

    const tickCommands = this.store.readTickCommandsRange(
      startAfterTick,
      this.currentTick,
    );

    const connectedMask = this.peers.getConnectedPlayerMask();
    const activePlayers = Math.max(1, countMaskBits(connectedMask));
    const rewindProposal = this.rewindVote.buildCatchupProposal(
      this.branchId,
      activePlayers,
      connectedMask,
    );

    return {
      simVersion: this.simVersion,
      seed: this.seed,
      config: this.roomConfig,
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      ...(this.paused && this.pausedBySlot > 0
        ? { pausedBySlot: this.pausedBySlot }
        : {}),
      matchStatus: this.matchStatus,
      snapshot,
      tickCommands,
      safeSpots: this.store.readSafeSpots(),
      rewindProposal,
      pendingCommands: !this.shouldRunMetronome()
        ? this.getCanonicalPendingCommandsSync()
        : [],
      players: this.readPlayerProfilesSync(connectedMask),
      spectatorCount: Math.min(255, this.peers.getConnectedSpectatorCount()),
    };
  }
}
