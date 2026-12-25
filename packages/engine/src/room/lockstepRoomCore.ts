import {
  CLOSE_REASON_SUPERSEDED,
  HEX_TOKEN_RE,
  NET_TUNING,
  WS_C2S_COMMANDS,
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
  sha256Bytes,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  DigestSubsystemName,
  JoinRoomResponse,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSnapshotRecord,
} from '../protocol/index.ts';
import { MAX_COMMANDS_PER_TICK } from '../sim/replayCodec.ts';
import { DEFAULT_TICK_HZ, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  StateDigest,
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
import {
  canonicalizeTickCommandsByPlayer,
  computePeerConsensusTarget,
  createRoomFullError,
  createRoomNotInitializedError,
  createSyntheticRootHashes,
  encodeBoundedPendingCommandsBlob,
  generateSeedU32,
  generateSessionTokenHex,
  isActivePlayerAttachment,
  parseSocketAttachment,
  resolvePausedBySlot,
  sha256TokenBytes,
  timingSafeEqualBytes,
} from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import { RoomLobbyController } from './roomLobbyController.ts';
import { RoomMetronome } from './roomMetronome.ts';
import { RoomRewindVoteState } from './roomRewindVote.ts';
import type { RewindVoteOutcome } from './roomRewindVote.ts';
import { RoomSqlStore } from './roomStore.ts';
import type { RoomSqlPort } from './sqlPort.ts';

interface PeerHeartbeatReport<TMatchStatus extends number> {
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
  snapshotSha256?: Uint8Array | undefined;
}

interface RateTokenBucketState {
  tokens: number;
  lastMs: number;
  lastTick: number;
}

export const CLOCK_PING_COOLDOWN_MS = 250 as const;
export const RTC_SIGNAL_RATE_LIMIT_MAX = 64 as const;
export const RTC_SIGNAL_RATE_LIMIT_WINDOW_MS = 5000 as const;
export const DEFAULT_MAX_CONNECTED_SPECTATORS = 32 as const;
const MAX_FUTURE_SCHEDULE_TICKS = 8 as const;
const MAX_TRACKED_HEARTBEAT_TICKS = 64 as const;
const MAX_TRACKED_HEARTBEAT_TICKS_PER_SLOT = 12 as const;
const HEARTBEAT_BUCKET_CAPACITY = 8 as const;
const HEARTBEAT_REFILL_PER_MS = 3 / 1000;
const HEARTBEAT_REFILL_PER_TICK = 0.05;
const SNAPSHOT_UPLOAD_BUCKET_CAPACITY = 4 as const;
const SNAPSHOT_UPLOAD_REFILL_PER_MS = 1 / 1000;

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
  private readonly nowMsOverride: (() => number) | undefined;
  private readonly store: RoomSqlStore;
  private readonly quota: RoomQuotaPort | undefined;
  private readonly metronome: RoomMetronome;
  private readonly lobby: RoomLobbyController<TConfig, TPeer>;
  private readonly rewindVote: RoomRewindVoteState;
  private readonly peerLinkTracker: ServerPeerLinkTracker;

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

  private pendingCommands: TCmd[] = [];
  private nextPendingSeq = 0;
  private pendingPausedMergedCount = 0;
  private readonly scheduledFutureCommands = new Map<number, TCmd[]>();
  private pendingRoomInit: Promise<void> | null = null;

  private readonly peerAttachments = new Map<TPeer, SocketAttachment>();
  private readonly supersededPeers = new WeakSet<TPeer>();
  private readonly lastClockPingByUid = new Map<string, number>();
  private readonly rtcSignalTimestampsByUid = new Map<string, number[]>();
  private readonly heartbeatBucketsBySlot = new Map<number, RateTokenBucketState>();
  private readonly heartbeatTicksBySlot = new Map<number, number[]>();
  private snapshotUploadBucket: RateTokenBucketState | null = null;
  private readonly tickHeartbeats = new Map<
    number,
    Map<number, PeerHeartbeatReport<TMatchStatus>>
  >();
  private activeDesync: RoomDesyncRecord<TSlotLabel> | null = null;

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
      adapter.maxConnectedSpectators !== undefined &&
      (!Number.isInteger(adapter.maxConnectedSpectators) ||
        adapter.maxConnectedSpectators < 0)
    ) {
      throw new RangeError(
        `Invalid maxConnectedSpectators: ${adapter.maxConnectedSpectators} (expected integer >= 0)`,
      );
    }
    this.adapter = adapter;
    this.host = host;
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
    const validateLobby = adapter.validateLobbyConfig;
    this.lobby = new RoomLobbyController<TConfig, TPeer>({
      isInitialized: () => this.initialized,
      getBranchId: () => this.branchId,
      getCurrentTick: () => this.currentTick,
      getRoomConfig: () => this.roomConfig,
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
      getConnectedPlayerMask: (excludePeer) =>
        this.getConnectedPlayerMask(excludePeer),
      getConnectedPlayerCount: (excludePeer) =>
        this.getConnectedPlayerCount(excludePeer),
      getDesignatedUploaderSlot: () => this.getDesignatedUploaderSlot(),
      nowMs: () => this.nowMs(),
      ...hostTimers,
      requirePlayerRole: (peer, attachment, msg) =>
        this.requirePlayerRole(peer, attachment, msg),
      encodeConfig: (cfg) => this.adapter.protocol.encodeConfig(cfg),
      encodeErrorFrame: (code, msg) =>
        this.adapter.protocol.encodeServerErrorFrame(code, msg),
      encodeLobbyStateFrame: (payload) =>
        this.adapter.protocol.encodeServerLobbyStateFrame(payload),
      encodeLobbyConfigFrame: (payload) =>
        this.adapter.protocol.encodeServerLobbyConfigFrame(payload),
      encodePeerRosterFrame: (payload) =>
        this.adapter.protocol.encodeServerPeerRosterFrame(payload),
      encodePlayerDirectoryFrame: (connectedMask) =>
        this.encodePlayerDirectoryFrameSync(connectedMask),
      sendBinary: (peer, bytes) => this.sendBinarySafe(peer, bytes),
      broadcastBinary: (bytes, excludePeer) =>
        this.broadcastBinary(bytes, excludePeer),
      persistLobbyColumns: (inLobby, readyMask, launchAtMs) =>
        this.store.updateLobbyColumns(inLobby, readyMask, launchAtMs),
      commitLobbyConfig: (nextSeed, validatedConfig, nextConfigBlob) => {
        this.store.transactionSync(() => {
          this.store.applyLobbyConfigUpdate(nextSeed, nextConfigBlob);
        });
        this.seed = nextSeed;
        this.roomConfig = validatedConfig;
        this.tickHeartbeats.clear();
        this.heartbeatBucketsBySlot.clear();
        this.snapshotUploadBucket = null;
      },
      onMatchLaunch: (actorSlot) => {
        this.paused = false;
        this.pausedBySlot = 0;
        this.store.transactionSync(() => {
          this.persistRoomMetaSync();
        });
        this.peerLinkTracker.reset(
          this.getConnectedPlayerMask(),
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
    return this.host.getOpenPeers().length;
  }

  public getConnectedPlayerCount(excludePeer?: TPeer): number {
    return countMaskBits(this.getConnectedPlayerMask(excludePeer));
  }

  public canAcceptAuthenticatedPeer(
    identity: SocketAttachment,
    maxSpectatorsOverride?: number,
    excludePeer?: TPeer,
  ): boolean {
    if (identity.role !== 'spectator') {
      return true;
    }
    const maxSpectators =
      maxSpectatorsOverride ??
      this.adapter.maxConnectedSpectators ??
      DEFAULT_MAX_CONNECTED_SPECTATORS;
    let connectedOtherSpectators = 0;
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (
        att !== null &&
        att.role === 'spectator' &&
        att.playerUid !== identity.playerUid
      ) {
        connectedOtherSpectators++;
      }
    }
    return connectedOtherSpectators < maxSpectators;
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
        if (this.scheduledFutureCommands.size > 0) {
          this.drainFutureCommandsIntoPendingSync();
        }
        this.persistRoomMetaSync();
      } catch {
        // Ignore if SQLite handle was already closed externally
      }
    }
    this.quota?.flush();
    this.peerAttachments.clear();
    this.lastClockPingByUid.clear();
    this.rtcSignalTimestampsByUid.clear();
  }

  public rehydrateFromStorageSync(): void {
    const maxPlayers = this.adapter.protocol.maxPlayers;

    this.peerAttachments.clear();
    const peers = this.host.getOpenPeers();
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const parsed = parseSocketAttachment(
        this.host.readPeerAttachment(peer),
        maxPlayers,
      );
      if (parsed !== null) {
        this.peerAttachments.set(peer, parsed);
      }
    }
    const rehydratedMask = this.getConnectedPlayerMask();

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

        if (meta.pendingCommandsBlob !== null) {
          const restored = this.adapter.protocol.decodeTickCommands(
            meta.pendingCommandsBlob,
            (maxPersistedTick + 1) >>> 0,
            config,
          );
          this.pendingCommands = restored;
          this.nextPendingSeq = restored.length >>> 0;
          this.pendingPausedMergedCount =
            this.paused && this.adapter.mergePausedCommands !== undefined
              ? restored.length
              : 0;
        } else {
          this.pendingCommands = [];
          this.nextPendingSeq = 0;
          this.pendingPausedMergedCount = 0;
        }
        this.scheduledFutureCommands.clear();

        this.activeDesync = this.store.readRoomDesync(
          branchId,
          this.adapter.protocol.digestSlotLabels,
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

        if (!committedRewindOnWake && maxPersistedTick !== meta.currentTick) {
          this.store.updateCurrentTick(maxPersistedTick);
        }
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
  }

  public async createOrJoinRoom(
    roomId: string,
    request?: TJoinReq,
    options: CreateOrJoinRoomOptions = {},
  ): Promise<JoinRoomResponse<TMatchStatus>> {
    this.roomIdLabel = roomId;
    const req = request;

    if (!this.initialized && this.pendingRoomInit !== null) {
      try {
        await this.pendingRoomInit;
      } catch {
        // Prior creator failed; evaluate this request cleanly.
      }
    }

    if (req?.sessionToken !== undefined && req.sessionToken.length > 0) {
      const existing = await this.authenticateSessionToken(req.sessionToken);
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

    let createdNewRoom = false;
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

      const initPromise = (async () => {
        await this.quota?.assertAndConsumeNewRoom(options.creatorIpHash);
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
        });

        this.initialized = true;
        createdNewRoom = true;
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
      })();

      this.pendingRoomInit = initPromise;
      try {
        await initPromise;
      } finally {
        if (this.pendingRoomInit === initPromise) {
          this.pendingRoomInit = null;
        }
      }
    }

    if (!createdNewRoom) {
      this.quota?.recordDirectRequest();
    }

    const sessionToken = generateSessionTokenHex();
    const tokenHash = await sha256TokenBytes(sessionToken);
    const playerUid = crypto.randomUUID();

    if (req?.spectator === true) {
      this.store.transactionSync(() => {
        this.store.insertSpectatorAndPrune(playerUid, tokenHash);
      });
      return this.buildJoinResponse(roomId, 0, playerUid, sessionToken, 'spectator');
    }

    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    const takenSlots = this.store.readTakenPlayerSlots();

    let assignedSlot = 0;
    for (let candidate = 1; candidate <= playerCount; candidate++) {
      if (!takenSlots.has(candidate)) {
        assignedSlot = candidate;
        break;
      }
    }

    if (assignedSlot === 0) {
      throw createRoomFullError(roomId, playerCount);
    }

    const role: RoomRole = assignedSlot === 1 ? 'host' : 'guest';
    const displayName =
      (req?.displayName !== undefined
        ? sanitizeDisplayName(req.displayName)
        : null) ?? formatDefaultPlayerName(assignedSlot);
    this.store.insertPlayer({
      slot: assignedSlot,
      playerUid,
      role,
      tokenSha256: tokenHash,
      displayName,
    });

    return this.buildJoinResponse(roomId, assignedSlot, playerUid, sessionToken, role);
  }

  public async getCatchupBundleBytes(
    options: CatchupQueryOptions = {},
  ): Promise<Uint8Array> {
    this.quota?.recordDirectRequest();
    this.assertInitialized();
    const bundle = this.readCatchupBundleSync(options);
    return this.adapter.protocol.encodeCatchupBundle(bundle);
  }

  public async getRoomInspection(): Promise<
    RoomInspectionSummary<TSlotLabel, TMatchStatus>
  > {
    this.quota?.recordDirectRequest();
    if (!this.initialized) {
      return {
        initialized: false,
        simVersion: this.simVersion,
        seed: this.seed,
        branchId: this.branchId,
        currentTick: this.currentTick,
        paused: this.paused,
        matchStatus: this.matchStatus,
        activeTimer: this.metronome.isActive || this.lobby.hasActiveTimer,
        connectedSockets: this.getOpenPeers().length,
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

    return {
      initialized: this.initialized,
      simVersion: this.simVersion,
      seed: this.seed,
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      matchStatus: this.matchStatus,
      activeTimer: this.metronome.isActive || this.lobby.hasActiveTimer,
      connectedSockets: this.getOpenPeers().length,
      connectedPlayerMask: this.getConnectedPlayerMask(),
      uploaderSlot: this.getDesignatedUploaderSlot(),
      tickCommandRowCount: this.store.readTickCommandCount(),
      snapshotTicks: this.store.readVerifiedSnapshotTicks(),
      safeSpots: this.store.readSafeSpots(),
      desync: this.activeDesync,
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
    return this.acceptPeerSnapshotSync(auth.slot, branchId, tick, rootHash, stateBlob);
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
      desync: this.activeDesync,
      safeSpots: this.store.readSafeSpots(),
    };
  }

  public async stepAuthoritativeTicks(count = 1): Promise<number> {
    this.assertInitialized();
    const steps = Math.max(0, Math.min(2048, Math.trunc(count)));
    for (let i = 0; i < steps; i++) {
      this.closeNextTickSync();
    }
    return this.currentTick;
  }

  public async authenticateSessionToken(
    sessionToken: string,
  ): Promise<SocketAttachment | null> {
    if (!this.initialized) {
      return null;
    }
    const normalized = sessionToken.trim().toLowerCase();
    if (!HEX_TOKEN_RE.test(normalized)) {
      return null;
    }
    const candidateHash = await sha256TokenBytes(normalized);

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
    const existingPeers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < existingPeers.length; i++) {
      const prevPeer = existingPeers[i];
      if (prevPeer === undefined) continue;
      const prevAtt = this.readPeerAttachment(prevPeer);
      if (prevAtt !== null && prevAtt.playerUid === playerUid) {
        this.supersededPeers.add(prevPeer);
        this.clearPeerAttachment(prevPeer);
        this.host.closePeer(prevPeer, 1000, CLOSE_REASON_SUPERSEDED);
      }
    }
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
    this.host.writePeerAttachment(peer, identity);
    this.peerAttachments.set(peer, identity);
    this.supersedeExistingPeersForUid(identity.playerUid, peer);

    const connectedMask = this.getConnectedPlayerMask();
    const uploaderSlot = this.getDesignatedUploaderSlot();
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);

    this.sendBinarySafe(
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
      this.sendBinarySafe(
        peer,
        this.adapter.protocol.encodeServerRewindProposalFrame(
          this.rewindVote.buildActivePayload(
            this.getConnectedPlayerCount(),
            connectedMask,
          ),
        ),
      );
    }

    if (!this.shouldRunMetronome() && this.pendingCommands.length > 0) {
      this.sendBinarySafe(peer, this.encodePendingCommandsFrameSync());
    }

    if (this.activeDesync !== null && this.activeDesync.branchId === this.branchId) {
      this.sendBinarySafe(
        peer,
        this.adapter.protocol.encodeServerDesyncAlertFrame({
          slotA: this.activeDesync.slotA,
          slotB: this.activeDesync.slotB,
          subsystem: this.activeDesync.subsystem,
          branchId: this.activeDesync.branchId,
          tick: this.activeDesync.tick,
          hashA: this.adapter.protocol.getDigestHashForSubsystem(
            this.activeDesync.hashesA,
            this.activeDesync.subsystem,
          ),
          hashB: this.adapter.protocol.getDigestHashForSubsystem(
            this.activeDesync.hashesB,
            this.activeDesync.subsystem,
          ),
        }),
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

    const attachment = this.readPeerAttachment(peer);
    if (attachment === null) {
      this.sendBinarySafe(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Missing WebSocket attachment',
        ),
      );
      return;
    }

    const bytes = coerceBinaryPayload(message);
    if (bytes === null) {
      this.sendBinarySafe(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_BAD_FRAME,
          'Unsupported binary frame payload',
        ),
      );
      return;
    }
    const frameTag = bytes[0] ?? 0;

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
      this.sendBinarySafe(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(code, msg),
      );
      return;
    }

    if (tagged.kind === 'custom') {
      if (this.adapter.handleCustomFrame === undefined) {
        this.sendBinarySafe(
          peer,
          this.adapter.protocol.encodeServerErrorFrame(
            WS_ERR_BAD_FRAME,
            `Unsupported custom client frame opcode: 0x${tagged.opcode.toString(16)}`,
          ),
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
        hasActiveDesync: this.activeDesync !== null,
        requirePlayerRole: (unauthorizedMessage) =>
          this.requirePlayerRole(peer, attachment, unauthorizedMessage),
        sendBinary: (targetPeer, payload, delivery) =>
          this.sendBinarySafe(targetPeer, payload, delivery),
        sendError: (errorCode, errorMessage) =>
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(errorCode, errorMessage),
          ),
        broadcastBinary: (payload, excludePeer, delivery) =>
          this.broadcastBinary(payload, excludePeer, delivery),
        setPausedStateSync: (nextPaused, actorSlot) =>
          this.setPausedStateSync(nextPaused, actorSlot),
        enableEndedMatchContinueSync: (actorSlot) => {
          if (
            this.activeDesync !== null ||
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
        this.sendBinarySafe(
          peer,
          this.adapter.protocol.encodeServerErrorFrame(WS_ERR_BAD_FRAME, msg),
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(code, msg),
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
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
        if (!this.consumeHeartbeatQuota(attachment.slot)) {
          return;
        }
        this.handlePeerHeartbeatSync(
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Cannot upload snapshots before match starts',
            ),
          );
          return;
        }
        const res = this.acceptPeerSnapshotSync(
          attachment.slot,
          decoded.branchId,
          decoded.tick,
          decoded.rootHash,
          decoded.stateBlob,
        );
        if (res.accepted) {
          this.recordPeerLinkActivitySync(attachment.slot);
        } else if (res.reason !== undefined && res.reason !== 'stale_branch') {
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_SNAPSHOT,
              res.reason,
            ),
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        if (!decoded.paused && this.activeDesync !== null) {
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Room is halted due to desync; rewind to recover',
            ),
          );
          return;
        }
        if (
          !decoded.paused &&
          this.matchStatus !== this.adapter.activeMatchStatus &&
          !this.endedMatchContinueEnabled
        ) {
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Match has ended; continue in sandbox or reset to unpause',
            ),
          );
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Cannot rewind before match starts',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(WS_ERR_INVALID_REWIND, msg),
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
        this.sendBinarySafe(
          peer,
          this.adapter.protocol.encodeServerClockPongFrame({
            branchId: this.branchId,
            seq: decoded.seq,
            clientSendMs: decoded.clientSendMs,
            serverTick: this.currentTick,
          }),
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
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              `Invalid rtcSignal target slot: ${decoded.toSlot}`,
            ),
          );
          return;
        }
        if (decoded.toSlot === attachment.slot) {
          this.sendBinarySafe(
            peer,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Cannot relay WebRTC signaling to self',
            ),
          );
          return;
        }
        if (!this.consumeRtcSignalQuota(attachment.playerUid, this.nowMs())) {
          return;
        }
        const targetPeer = this.findOpenPeerBySlot(decoded.toSlot);
        if (targetPeer === null) {
          return;
        }
        this.sendBinarySafe(
          targetPeer,
          this.adapter.protocol.encodeServerRtcSignalFrame({
            branchId: this.branchId,
            fromSlot: attachment.slot,
            signalKind: decoded.signalKind,
            payload: decoded.payload,
          }),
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
    const attachment = this.readPeerAttachment(peer);
    const wasSuperseded = this.supersededPeers.has(peer);
    this.supersededPeers.delete(peer);
    this.clearPeerAttachment(peer);

    this.host.closePeer(peer, code, reason);

    if (!this.initialized) {
      this.metronome.stop(false);
      return;
    }
    if (wasSuperseded) {
      return;
    }

    if (!wasSuperseded && attachment !== null && attachment.slot >= 1) {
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
        remainingPlayerCount: this.getConnectedPlayerCount(peer),
        remainingPlayerMask: this.getConnectedPlayerMask(peer),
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

    const connectedMask = this.getConnectedPlayerMask(peer);
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    if (playerCount <= 1 && countMaskBits(connectedMask) === 1) {
      this.store.promoteSoleSurvivorSnapshots(connectedMask);
    }
    const uploaderSlot = this.getDesignatedUploaderSlot(peer);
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
    if (!wasSuperseded && attachment !== null) {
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
      (this.activeDesync !== null ||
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
      this.drainFutureCommandsIntoPendingSync();
    }
    this.syncMetronome(excludePeer);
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
    if (this.paused && this.pendingCommands.length > 0) {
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
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = activeStatus;
    this.endedMatchContinueEnabled = false;
    this.lobby.resetState(enterLobby);
    this.activeDesync = null;
    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.pendingPausedMergedCount = 0;
    this.scheduledFutureCommands.clear();
    this.rewindVote.clear();
    this.tickHeartbeats.clear();
    this.heartbeatTicksBySlot.clear();
    this.heartbeatBucketsBySlot.clear();
    this.snapshotUploadBucket = null;
    this.adapter.onRoomReset?.(input.config);
    const shouldRun = this.shouldRunMetronome();
    this.peerLinkTracker.reset(
      this.getConnectedPlayerMask(),
      this.adapter.protocol.maxPlayers,
      this.nowMs(),
      shouldRun,
    );

    // Restart metronome if needed so any tickHz change takes effect immediately
    this.metronome.restart(shouldRun);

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
    this.host.sendBinary(peer, bytes, delivery);
  }

  public broadcastBinary(
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery: FrameDeliveryMode = 'reliable',
  ): void {
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer !== undefined) {
        this.sendBinarySafe(peer, bytes, delivery);
      }
    }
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
      this.sendBinarySafe(
        peer,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_UNAUTHORIZED,
          unauthorizedMessage,
        ),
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
    };
  }

  private clearPeerAttachment(peer: TPeer): void {
    this.peerAttachments.delete(peer);
    this.host.writePeerAttachment(peer, null);
  }

  private readPeerAttachment(peer: TPeer): SocketAttachment | null {
    const cached = this.peerAttachments.get(peer);
    if (cached !== undefined) {
      return cached;
    }
    const parsed = parseSocketAttachment(
      this.host.readPeerAttachment(peer),
      this.adapter.protocol.maxPlayers,
    );
    if (parsed !== null) {
      this.peerAttachments.set(peer, parsed);
    }
    return parsed;
  }

  private getOpenPeers(excludePeer?: TPeer): TPeer[] {
    const all = this.host.getOpenPeers();
    if (excludePeer === undefined) {
      return [...all];
    }
    const open: TPeer[] = [];
    for (let i = 0; i < all.length; i++) {
      const peer = all[i];
      if (peer !== undefined && peer !== excludePeer) {
        open.push(peer);
      }
    }
    return open;
  }

  private findOpenPeerBySlot(targetSlot: number): TPeer | null {
    const peers = this.getOpenPeers();
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (att !== null && att.slot === targetSlot && att.role !== 'spectator') {
        return peer;
      }
    }
    return null;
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

  private getSnapshotConsensusTarget(): number {
    return this.adapter.getPlayerCount(this.roomConfig) <= 1 ? 1 : 2;
  }

  private consumeHeartbeatQuota(slot: number): boolean {
    const now = this.nowMs();
    const tick = this.currentTick;
    let bucket = this.heartbeatBucketsBySlot.get(slot);
    if (bucket === undefined) {
      bucket = {
        tokens: HEARTBEAT_BUCKET_CAPACITY - 1,
        lastMs: now,
        lastTick: tick,
      };
      this.heartbeatBucketsBySlot.set(slot, bucket);
      return true;
    }
    const elapsedMs = Math.max(0, now - bucket.lastMs);
    const elapsedTicks = Math.max(0, tick - bucket.lastTick);
    if (elapsedMs > 0 || elapsedTicks > 0) {
      const refill = Math.max(
        elapsedMs * HEARTBEAT_REFILL_PER_MS,
        elapsedTicks * HEARTBEAT_REFILL_PER_TICK,
      );
      bucket.tokens = Math.min(HEARTBEAT_BUCKET_CAPACITY, bucket.tokens + refill);
      bucket.lastMs = now;
      bucket.lastTick = tick;
    }
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  private consumeSnapshotUploadQuota(): boolean {
    const now = this.nowMs();
    const tick = this.currentTick;
    const tickRefillRate = 1 / Math.max(1, this.resolveRoomTickHz());
    const bucket = this.snapshotUploadBucket;
    if (bucket === null) {
      this.snapshotUploadBucket = {
        tokens: SNAPSHOT_UPLOAD_BUCKET_CAPACITY - 1,
        lastMs: now,
        lastTick: tick,
      };
      return true;
    }
    const elapsedMs = Math.max(0, now - bucket.lastMs);
    const elapsedTicks = Math.max(0, tick - bucket.lastTick);
    if (elapsedMs > 0 || elapsedTicks > 0) {
      const refill = Math.max(
        elapsedMs * SNAPSHOT_UPLOAD_REFILL_PER_MS,
        elapsedTicks * tickRefillRate,
      );
      bucket.tokens = Math.min(
        SNAPSHOT_UPLOAD_BUCKET_CAPACITY,
        bucket.tokens + refill,
      );
      bucket.lastMs = now;
      bucket.lastTick = tick;
    }
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  private getConnectedPlayerMask(excludePeer?: TPeer): number {
    let mask = 0;
    const maxPlayers = this.adapter.protocol.maxPlayers;
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (att !== null && att.slot >= 1 && att.slot <= maxPlayers) {
        mask |= 1 << (att.slot - 1);
      }
    }
    return mask;
  }

  private getDesignatedUploaderSlot(excludePeer?: TPeer): number {
    const mask = this.getConnectedPlayerMask(excludePeer);
    const maxPlayers = this.adapter.protocol.maxPlayers;
    for (let slot = 1; slot <= maxPlayers; slot++) {
      if ((mask & (1 << (slot - 1))) !== 0) {
        return slot;
      }
    }
    return 0;
  }

  private getConnectedSpectatorCount(excludePeer?: TPeer): number {
    let count = 0;
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (att !== null && att.role === 'spectator') {
        count++;
      }
    }
    return count;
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
      spectatorCount: Math.min(255, this.getConnectedSpectatorCount(excludePeer)),
      players: this.readPlayerProfilesSync(connectedMask),
    });
  }

  private getCanonicalPendingCommandsSync(): TCmd[] {
    const targetTick = (this.currentTick + 1) >>> 0;
    return canonicalizeTickCommandsByPlayer(
      this.pendingCommands,
      targetTick,
      this.pendingPausedMergedCount,
    );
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

  private drainFutureCommandsIntoPendingSync(): void {
    if (this.scheduledFutureCommands.size === 0) {
      return;
    }
    const targetTick = (this.currentTick + 1) >>> 0;
    const futureTicks = Array.from(this.scheduledFutureCommands.keys()).sort(
      (a, b) => a - b,
    );
    const allDrained: TCmd[] = [...this.pendingCommands];
    for (let i = 0; i < futureTicks.length; i++) {
      const tick = futureTicks[i];
      if (tick === undefined) continue;
      const bucket = this.scheduledFutureCommands.get(tick);
      if (bucket === undefined) continue;
      for (let j = 0; j < bucket.length; j++) {
        const cmd = bucket[j];
        if (cmd !== undefined) {
          allDrained.push(cmd);
        }
      }
    }

    // Fast path: encode all drained commands in a single O(N) check
    if (allDrained.length <= MAX_COMMANDS_PER_TICK) {
      const canonicalAll = canonicalizeTickCommandsByPlayer(
        allDrained,
        targetTick,
        this.pendingPausedMergedCount,
      );
      try {
        encodeBoundedPendingCommandsBlob(
          canonicalAll,
          this.roomConfig,
          (cmds, cfg) => this.adapter.protocol.encodeTickCommands(cmds, cfg),
        );
        this.scheduledFutureCommands.clear();
        this.pendingCommands = canonicalAll;
        this.nextPendingSeq = canonicalAll.length >>> 0;
        return;
      } catch {
        // Fall through to chronological prefix truncation below
      }
    }

    // Slow path: retain the longest chronological prefix that fits within tick & byte caps
    const merged: TCmd[] = [...this.pendingCommands];
    outer: for (let i = 0; i < futureTicks.length; i++) {
      const tick = futureTicks[i];
      if (tick === undefined) continue;
      const bucket = this.scheduledFutureCommands.get(tick);
      if (bucket === undefined) continue;
      for (let j = 0; j < bucket.length; j++) {
        if (merged.length >= MAX_COMMANDS_PER_TICK) {
          break outer;
        }
        const cmd = bucket[j];
        if (cmd === undefined) continue;
        const nextCandidate = canonicalizeTickCommandsByPlayer(
          [...merged, cmd],
          targetTick,
          this.pendingPausedMergedCount,
        );
        try {
          encodeBoundedPendingCommandsBlob(
            nextCandidate,
            this.roomConfig,
            (cmds, cfg) => this.adapter.protocol.encodeTickCommands(cmds, cfg),
          );
          merged.push(cmd);
        } catch {
          // Stop at first overflow so later ticks cannot jump ahead of dropped commands
          break outer;
        }
      }
    }
    this.scheduledFutureCommands.clear();
    this.pendingCommands = canonicalizeTickCommandsByPlayer(
      merged,
      targetTick,
      this.pendingPausedMergedCount,
    );
    this.nextPendingSeq = this.pendingCommands.length >>> 0;
  }

  private enqueueAuthoritativeCommandsSync(
    playerSlot: number,
    commands: readonly TCmd[],
    excludePeer?: TPeer,
    requestedTick?: number,
  ): void {
    if (commands.length === 0) {
      return;
    }
    const nextTick = (this.currentTick + 1) >>> 0;
    const isPausedQueue = !this.shouldRunMetronome(excludePeer);
    const clampedRequestedTick =
      !isPausedQueue && requestedTick !== undefined && requestedTick > nextTick
        ? (Math.min(
            requestedTick >>> 0,
            (nextTick + MAX_FUTURE_SCHEDULE_TICKS) >>> 0,
          ) >>> 0)
        : nextTick;
    const targetTick = clampedRequestedTick;

    if (targetTick > nextTick) {
      const existingFuture = this.scheduledFutureCommands.get(targetTick) ?? [];
      const incomingFuture: TCmd[] = [];
      let futureSeq = existingFuture.length >>> 0;
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (cmd === undefined) continue;
        const stamped = this.adapter.stampIngressCommand(
          cmd,
          targetTick,
          futureSeq,
          playerSlot,
          this.roomConfig,
        );
        futureSeq = (futureSeq + 1) >>> 0;
        incomingFuture.push(stamped);
      }
      if (incomingFuture.length === 0) {
        return;
      }
      if (existingFuture.length + incomingFuture.length > MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      const canonicalFuture = canonicalizeTickCommandsByPlayer(
        [...existingFuture, ...incomingFuture],
        targetTick,
      );
      encodeBoundedPendingCommandsBlob(
        canonicalFuture,
        this.roomConfig,
        (cmds, cfg) => this.adapter.protocol.encodeTickCommands(cmds, cfg),
      );
      this.scheduledFutureCommands.set(targetTick, canonicalFuture);
      return;
    }

    const incomingStamped: TCmd[] = [];
    let candidateSeq = this.nextPendingSeq;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      const seq = candidateSeq;
      candidateSeq = (candidateSeq + 1) >>> 0;
      const stamped = this.adapter.stampIngressCommand(
        cmd,
        targetTick,
        seq,
        playerSlot,
        this.roomConfig,
      );
      incomingStamped.push(stamped);
    }

    if (incomingStamped.length === 0) {
      return;
    }

    let candidatePending: readonly TCmd[];
    let nextPausedMergedCount = this.pendingPausedMergedCount;
    if (isPausedQueue && this.adapter.mergePausedCommands !== undefined) {
      const merged = this.adapter.mergePausedCommands(
        this.pendingCommands,
        incomingStamped,
        this.roomConfig,
      );
      if (merged.nextPending.length > MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      if (!merged.changed) {
        return;
      }
      candidatePending = merged.nextPending;
      nextPausedMergedCount = merged.nextPending.length;
    } else {
      if (this.pendingCommands.length + incomingStamped.length > MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      candidatePending = [...this.pendingCommands, ...incomingStamped];
    }

    const canonicalNext = canonicalizeTickCommandsByPlayer(
      candidatePending,
      targetTick,
      nextPausedMergedCount,
    );
    const pendingBlob =
      canonicalNext.length === 0
        ? null
        : encodeBoundedPendingCommandsBlob(
            canonicalNext,
            this.roomConfig,
            (cmds, cfg) => this.adapter.protocol.encodeTickCommands(cmds, cfg),
          );

    if (isPausedQueue) {
      const pendingFrame = this.adapter.protocol.encodeServerPendingCommandsFrame(
        {
          branchId: this.branchId,
          tick: targetTick,
          commands: canonicalNext,
        },
        this.roomConfig,
      );
      this.store.updatePendingCommandsBlob(pendingBlob);
      this.pendingCommands = canonicalNext;
      this.nextPendingSeq = canonicalNext.length >>> 0;
      this.pendingPausedMergedCount = nextPausedMergedCount;
      this.broadcastBinary(pendingFrame, excludePeer);
      return;
    }

    this.pendingCommands = canonicalNext;
    this.nextPendingSeq = canonicalNext.length >>> 0;
    this.pendingPausedMergedCount = nextPausedMergedCount;
  }

  private closeNextTickSync(): void {
    const closedTick = (this.currentTick + 1) >>> 0;
    const queued = this.pendingCommands;

    const commandsForTick: TCmd[] =
      queued.length === 0
        ? []
        : canonicalizeTickCommandsByPlayer(
            queued,
            closedTick,
            this.pendingPausedMergedCount,
          );

    const { frame, commandsBlob } = this.adapter.protocol.encodeServerTickFrame(
      this.branchId,
      closedTick,
      commandsForTick,
      this.roomConfig,
    );

    const metaInterval = this.resolveMetaPersistIntervalTicks();
    const shouldPersistMetaTick = closedTick % metaInterval === 0;
    if (commandsForTick.length > 0 || shouldPersistMetaTick) {
      this.store.transactionSync(() => {
        if (commandsForTick.length > 0) {
          this.store.insertTickCommandsAndClearPending(closedTick, commandsBlob);
        }
        if (shouldPersistMetaTick) {
          this.store.updateCurrentTick(closedTick);
        }
      });
    }

    this.currentTick = closedTick;
    this.pendingPausedMergedCount = 0;
    const nextQueuedTick = (closedTick + 1) >>> 0;
    const promoted = this.scheduledFutureCommands.get(nextQueuedTick);
    if (promoted !== undefined) {
      this.scheduledFutureCommands.delete(nextQueuedTick);
      this.pendingCommands = promoted;
      this.nextPendingSeq = promoted.length >>> 0;
    } else {
      this.pendingCommands = [];
      this.nextPendingSeq = 0;
    }
    this.broadcastBinary(frame);

    if (this.isMatchInProgress() && !this.paused) {
      const transitions = this.peerLinkTracker.sweep(
        this.nowMs(),
        this.getConnectedPlayerMask(),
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
    if (!this.initialized || this.lobby.inLobby || this.activeDesync !== null) {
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
      this.activeDesync !== null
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

  private syncMetronome(excludePeer?: TPeer): void {
    const running = this.shouldRunMetronome(excludePeer);
    this.peerLinkTracker.setActiveTicking(running, this.nowMs());
    this.metronome.sync(running);
  }

  private persistRoomMetaSync(): void {
    if (!this.shouldRunMetronome() && this.scheduledFutureCommands.size > 0) {
      this.drainFutureCommandsIntoPendingSync();
    }
    let pendingBlob: Uint8Array | null = null;
    if (this.pendingCommands.length > 0) {
      pendingBlob = encodeBoundedPendingCommandsBlob(
        this.getCanonicalPendingCommandsSync(),
        this.roomConfig,
        (cmds, cfg) => this.adapter.protocol.encodeTickCommands(cmds, cfg),
      );
    }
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
  }

  private recordDesyncAndHaltSync(
    tick: number,
    slotA: number,
    slotB: number,
    subsystem: DigestSubsystemName<TSlotLabel>,
    hashesA: StateDigest,
    hashesB: StateDigest,
    hashA: number,
    hashB: number,
  ): void {
    const desyncRecord: RoomDesyncRecord<TSlotLabel> = {
      branchId: this.branchId,
      tick,
      slotA,
      slotB,
      subsystem,
      hashesA,
      hashesB,
    };
    this.activeDesync = desyncRecord;
    this.paused = true;
    this.pausedBySlot = 0;
    this.store.transactionSync(() => {
      this.store.upsertRoomDesync(desyncRecord);
      this.persistRoomMetaSync();
    });
    this.peerLinkTracker.setActiveTicking(false, this.nowMs());
    this.metronome.stop(false);
    this.broadcastBinary(
      this.adapter.protocol.encodeServerDesyncAlertFrame({
        slotA,
        slotB,
        subsystem,
        branchId: this.branchId,
        tick,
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
  }

  private handlePeerHeartbeatSync(
    slot: number,
    tick: number,
    hashes: StateDigest,
    reportedStatus: TMatchStatus,
    snapshotSha256?: Uint8Array,
  ): void {
    let slotTicks = this.heartbeatTicksBySlot.get(slot);
    if (slotTicks === undefined) {
      slotTicks = [];
      this.heartbeatTicksBySlot.set(slot, slotTicks);
    }

    let reportsAtTick = this.tickHeartbeats.get(tick);
    const snapRow = this.store.readSnapshotVerification(this.branchId, tick);
    let canPersistSlotReport = slotTicks.includes(tick);

    if (!canPersistSlotReport) {
      if (slotTicks.length < MAX_TRACKED_HEARTBEAT_TICKS_PER_SLOT) {
        canPersistSlotReport = true;
      } else {
        let lowestIdx = 0;
        for (let i = 1; i < slotTicks.length; i++) {
          if ((slotTicks[i] ?? 0xffffffff) < (slotTicks[lowestIdx] ?? 0xffffffff)) {
            lowestIdx = i;
          }
        }
        const lowestSlotTick = slotTicks[lowestIdx] ?? 0xffffffff;
        if (tick > lowestSlotTick) {
          slotTicks.splice(lowestIdx, 1);
          const oldMap = this.tickHeartbeats.get(lowestSlotTick);
          if (oldMap !== undefined) {
            oldMap.delete(slot);
            if (oldMap.size === 0) {
              this.tickHeartbeats.delete(lowestSlotTick);
            }
          }
          canPersistSlotReport = true;
        } else if (reportsAtTick === undefined && snapRow === null) {
          // Older solo heartbeat beyond this slot's 12-tick window with no teammate digest or snapshot to cross-check
          return;
        }
      }
    }

    if (reportsAtTick === undefined && canPersistSlotReport) {
      if (this.tickHeartbeats.size >= MAX_TRACKED_HEARTBEAT_TICKS) {
        let lowestTick = 0xffffffff;
        for (const existingTick of this.tickHeartbeats.keys()) {
          if (existingTick < lowestTick) {
            lowestTick = existingTick;
          }
        }
        if (tick <= lowestTick) {
          if (snapRow === null) {
            return;
          }
          canPersistSlotReport = false;
        } else {
          const evictedMap = this.tickHeartbeats.get(lowestTick);
          if (evictedMap !== undefined) {
            for (const evictedSlot of evictedMap.keys()) {
              const list = this.heartbeatTicksBySlot.get(evictedSlot);
              if (list !== undefined) {
                const idx = list.indexOf(lowestTick);
                if (idx !== -1) list.splice(idx, 1);
              }
            }
          }
          this.tickHeartbeats.delete(lowestTick);
        }
      }
      if (canPersistSlotReport) {
        reportsAtTick = new Map<number, PeerHeartbeatReport<TMatchStatus>>();
        this.tickHeartbeats.set(tick, reportsAtTick);
      }
    }
    if (canPersistSlotReport && !slotTicks.includes(tick)) {
      slotTicks.push(tick);
    }

    const existingForSlot = reportsAtTick?.get(slot);
    if (existingForSlot !== undefined) {
      if (
        this.adapter.protocol.findFirstDivergingSubsystem(
          existingForSlot.hashes,
          hashes,
        ) !== null
      ) {
        return;
      }
      if (
        existingForSlot.snapshotSha256 !== undefined &&
        snapshotSha256 !== undefined &&
        !timingSafeEqualBytes(existingForSlot.snapshotSha256, snapshotSha256)
      ) {
        return;
      }
    }

    if (reportsAtTick !== undefined) {
      for (const [otherSlot, otherReport] of reportsAtTick.entries()) {
        if (otherSlot === slot) continue;
        const diff = this.adapter.protocol.findFirstDivergingSubsystem(
          otherReport.hashes,
          hashes,
        );
        if (diff !== null) {
          this.store.deleteSnapshotAtTick(tick);
          this.recordDesyncAndHaltSync(
            tick,
            otherSlot,
            slot,
            diff.name,
            otherReport.hashes,
            hashes,
            diff.hashA,
            diff.hashB,
          );
          return;
        }
        if (
          snapshotSha256 !== undefined &&
          otherReport.snapshotSha256 !== undefined &&
          !timingSafeEqualBytes(otherReport.snapshotSha256, snapshotSha256)
        ) {
          this.store.deleteSnapshotAtTick(tick);
          this.recordDesyncAndHaltSync(
            tick,
            otherSlot,
            slot,
            'root',
            otherReport.hashes,
            hashes,
            otherReport.hashes.root >>> 0,
            hashes.root >>> 0,
          );
          return;
        }
      }
    }

    const resolvedSnapSha =
      snapshotSha256 ?? existingForSlot?.snapshotSha256;

    if (snapRow !== null) {
      const snapRoot = snapRow.rootHash;
      const peerRoot = hashes.root >>> 0;
      if (snapRoot !== peerRoot) {
        this.store.deleteSnapshotAtTick(tick);
        const uploaderRep = reportsAtTick?.get(snapRow.uploaderSlot);
        if (uploaderRep !== undefined) {
          const diff = this.adapter.protocol.findFirstDivergingSubsystem(
            uploaderRep.hashes,
            hashes,
          );
          if (diff !== null) {
            this.recordDesyncAndHaltSync(
              tick,
              snapRow.uploaderSlot,
              slot,
              diff.name,
              uploaderRep.hashes,
              hashes,
              diff.hashA,
              diff.hashB,
            );
            return;
          }
        }
        this.recordDesyncAndHaltSync(
          tick,
          snapRow.uploaderSlot,
          slot,
          'root',
          createSyntheticRootHashes(snapRoot),
          hashes,
          snapRoot,
          peerRoot,
        );
        return;
      }

      if (resolvedSnapSha !== undefined) {
        if (!timingSafeEqualBytes(snapRow.blobSha256, resolvedSnapSha)) {
          if (snapRow.verified === 0) {
            this.store.deleteSnapshotAtTick(tick);
            const uploaderPeer = this.findOpenPeerBySlot(snapRow.uploaderSlot);
            if (uploaderPeer !== null) {
              this.sendBinarySafe(
                uploaderPeer,
                this.adapter.protocol.encodeServerErrorFrame(
                  WS_ERR_INVALID_SNAPSHOT,
                  `Snapshot stateBlob SHA-256 rejected by peer slot ${slot}`,
                ),
              );
            }
          }
          if (canPersistSlotReport && reportsAtTick !== undefined) {
            reportsAtTick.set(slot, {
              hashes,
              matchStatus: reportedStatus,
              snapshotSha256: resolvedSnapSha,
            });
          }
          return;
        }

        const nextMask = snapRow.voterMask | (1 << (slot - 1));
        const neededVotes = this.getSnapshotConsensusTarget();
        const nextVerified =
          snapRow.verified !== 0 || countMaskBits(nextMask) >= neededVotes
            ? 1
            : 0;
        if (nextMask !== snapRow.voterMask || nextVerified !== snapRow.verified) {
          this.store.updateSnapshotVerification(tick, nextMask, nextVerified);
        }
      }
    }

    if (reportsAtTick === undefined) {
      return;
    }

    if (canPersistSlotReport) {
      reportsAtTick.set(slot, {
        hashes,
        matchStatus: reportedStatus,
        ...(resolvedSnapSha !== undefined
          ? { snapshotSha256: resolvedSnapSha }
          : {}),
      });
    }

    if (
      reportedStatus !== this.adapter.activeMatchStatus &&
      !this.endedMatchContinueEnabled &&
      this.activeDesync === null
    ) {
      const needed = computePeerConsensusTarget(this.getConnectedPlayerCount());
      let agreeing = 0;
      for (const [, rep] of reportsAtTick.entries()) {
        if (
          rep.matchStatus === reportedStatus &&
          (rep.hashes.root >>> 0) === (hashes.root >>> 0)
        ) {
          agreeing++;
        }
      }
      if (agreeing >= needed) {
        this.matchStatus = reportedStatus;
        this.paused = true;
        this.pausedBySlot = 0;
        this.peerLinkTracker.setActiveTicking(false, this.nowMs());
        this.metronome.stop(true);
        this.broadcastBinary(
          this.adapter.protocol.encodeServerPauseStateFrame({
            paused: true,
            matchStatus: this.matchStatus,
            actorSlot: slot,
            branchId: this.branchId,
            currentTick: this.currentTick,
          }),
        );
      }
    }
  }

  private acceptPeerSnapshotSync(
    uploaderSlot: number,
    branchId: number,
    tick: number,
    rootHash: number,
    stateBlob: Uint8Array,
  ): UploadSnapshotRpcResult {
    if ((branchId >>> 0) !== this.branchId) {
      return { accepted: false, reason: 'stale_branch' };
    }
    if (this.activeDesync !== null) {
      return { accepted: false, reason: 'Room is halted due to active desync' };
    }
    const designated = this.getDesignatedUploaderSlot();
    if (designated !== 0 && uploaderSlot !== designated) {
      return {
        accepted: false,
        reason: `Only designated uploader slot #${designated} may upload snapshots (got slot #${uploaderSlot})`,
      };
    }
    const targetTick = tick >>> 0;
    if (targetTick > this.currentTick) {
      return {
        accepted: false,
        reason: `Snapshot tick (${targetTick}) exceeds room currentTick (${this.currentTick})`,
      };
    }
    if (stateBlob.byteLength > NET_TUNING.maxSnapshotBytes) {
      return {
        accepted: false,
        reason: `Snapshot stateBlob byteLength (${stateBlob.byteLength}) exceeds maxSnapshotBytes (${NET_TUNING.maxSnapshotBytes})`,
      };
    }

    if (!this.consumeSnapshotUploadQuota()) {
      return {
        accepted: false,
        reason: 'Snapshot upload rate limit exceeded',
      };
    }

    let header;
    try {
      header = this.adapter.inspectSnapshotHeader(stateBlob, this.simVersion);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { accepted: false, reason: `Snapshot header rejected: ${msg}` };
    }

    if ((header.seed >>> 0) !== this.seed) {
      return {
        accepted: false,
        reason: `Snapshot seed (${header.seed}) does not match room seed (${this.seed})`,
      };
    }
    if ((header.tick >>> 0) !== targetTick) {
      return {
        accepted: false,
        reason: `Snapshot header tick (${header.tick}) does not match upload tick (${targetTick})`,
      };
    }
    if (!this.adapter.configsEqual(header.config, this.roomConfig)) {
      return {
        accepted: false,
        reason: 'Snapshot config does not match room_meta config_blob',
      };
    }

    const existingSnap = this.store.readSnapshotVerification(
      this.branchId,
      targetTick,
    );
    if (existingSnap !== null) {
      if (existingSnap.verified !== 0) {
        return {
          accepted: false,
          reason: `Snapshot at tick ${targetTick} is already verified`,
        };
      }
      if (
        existingSnap.uploaderSlot === uploaderSlot ||
        this.findOpenPeerBySlot(existingSnap.uploaderSlot) !== null
      ) {
        return {
          accepted: false,
          reason: `Snapshot at tick ${targetTick} is already pending verification`,
        };
      }
    }

    const blobSha256 = sha256Bytes(stateBlob);
    let voterMask = 1 << (uploaderSlot - 1);
    const reportsAtTick = this.tickHeartbeats.get(targetTick);
    if (reportsAtTick !== undefined) {
      for (const [peerSlot, rep] of reportsAtTick.entries()) {
        if ((rep.hashes.root >>> 0) !== (rootHash >>> 0)) {
          if (peerSlot !== uploaderSlot) {
            this.store.deleteSnapshotAtTick(targetTick);
            this.recordDesyncAndHaltSync(
              targetTick,
              peerSlot,
              uploaderSlot,
              'root',
              rep.hashes,
              createSyntheticRootHashes(rootHash),
              rep.hashes.root >>> 0,
              rootHash >>> 0,
            );
          }
          return {
            accepted: false,
            reason: `Snapshot rootHash 0x${(rootHash >>> 0).toString(16)} conflicts with peer slot ${peerSlot} heartbeat`,
          };
        }
        if (rep.snapshotSha256 !== undefined) {
          if (!timingSafeEqualBytes(rep.snapshotSha256, blobSha256)) {
            this.store.deleteSnapshotAtTick(targetTick);
            return {
              accepted: false,
              reason: `Snapshot stateBlob SHA-256 conflicts with peer slot ${peerSlot} heartbeat`,
            };
          }
          voterMask |= 1 << (peerSlot - 1);
        }
      }
      const uploaderRep = reportsAtTick.get(uploaderSlot);
      if (uploaderRep !== undefined && uploaderRep.snapshotSha256 === undefined) {
        uploaderRep.snapshotSha256 = blobSha256;
      }
    }

    const neededVotes = this.getSnapshotConsensusTarget();
    const verified = countMaskBits(voterMask) >= neededVotes ? 1 : 0;

    this.store.transactionSync(() => {
      this.store.upsertSnapshot({
        tick: targetTick,
        branchId: this.branchId,
        uploaderSlot,
        voterMask,
        verified,
        rootHash: rootHash >>> 0,
        blobSha256,
        stateBlob,
      });
      this.store.updateCurrentTick(this.currentTick);
      this.store.pruneSnapshots();
    });

    if (verified === 0) {
      this.broadcastBinary(
        this.adapter.protocol.encodeServerHashCheckFrame(this.branchId, targetTick),
      );
    }
    return { accepted: true };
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
    const connectedMask = this.getConnectedPlayerMask();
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
      connectedPlayerCount: this.getConnectedPlayerCount(),
      connectedPlayerMask: this.getConnectedPlayerMask(),
    });
    this.applyRewindVoteOutcomeSync(outcome);
  }

  private dismissSafeSpotSync(safeSpotId: number): void {
    const cleanId = safeSpotId >>> 0;
    this.store.deleteSafeSpot(cleanId);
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
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = activeStatus;
    this.endedMatchContinueEnabled = false;
    this.activeDesync = null;
    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.pendingPausedMergedCount = 0;
    this.scheduledFutureCommands.clear();
    this.rewindVote.clear();
    this.tickHeartbeats.clear();
    this.heartbeatTicksBySlot.clear();
    this.heartbeatBucketsBySlot.clear();
    this.snapshotUploadBucket = null;
    this.peerLinkTracker.onRewind(
      this.nowMs(),
      this.shouldRunMetronome(excludePeer),
    );

    this.syncMetronome(excludePeer);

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

    const connectedMask = this.getConnectedPlayerMask();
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
      spectatorCount: Math.min(255, this.getConnectedSpectatorCount()),
    };
  }
}
