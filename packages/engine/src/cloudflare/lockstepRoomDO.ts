import { DurableObject } from 'cloudflare:workers';
import {
  CLOSE_REASON_SUPERSEDED,
  HEX_TOKEN_RE,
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
  extractWsSessionToken,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  resolveLockstepTickIntervals,
  sanitizeDisplayName,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  DigestSubsystemName,
  JoinRoomResponse,
  LockstepProtocolCodec,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
} from '../protocol/index.ts';
import { MAX_COMMANDS_PER_TICK } from '../sim/replayCodec.ts';
import { DEFAULT_TICK_HZ, validateTickHz } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkStatus,
  StateDigest,
} from '../sim/types.ts';
import type {
  LobbyConfigValidationContext,
  LobbyLaunchPolicy,
} from './lobbyPolicy.ts';
import {
  DEFAULT_PEER_LINK_POLICY,
  ServerPeerLinkTracker,
} from './peerLinkTracker.ts';
import type {
  PeerLinkRoomPolicy,
  PeerLinkThresholds,
  PeerLinkTransition,
} from './peerLinkTracker.ts';
import {
  computePeerConsensusTarget,
  createRoomFullError,
  createRoomNotInitializedError,
  createSyntheticRootHashes,
  encodeBoundedPendingCommandsBlob,
  extractBearerToken,
  generateSeedU32,
  generateSessionTokenHex,
  isActivePlayerAttachment,
  isSendableCloseCode,
  parseSocketAttachment,
  resolvePausedBySlot,
  sha256TokenBytes,
  timingSafeEqualBytes,
} from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import { RoomLobbyController } from './roomLobbyController.ts';
import { RoomMetronome } from './roomMetronome.ts';
import { RoomQuotaTracker } from './roomQuotaTracker.ts';
import type {
  QuotaNamespaceBinding,
  QuotaStubLike,
} from './roomQuotaTracker.ts';
import { RoomRewindVoteState } from './roomRewindVote.ts';
import type { RewindVoteOutcome } from './roomRewindVote.ts';
import { RoomSqlStore } from './roomStore.ts';

const WS_READY_STATE_OPEN = 1 as const;

export type { QuotaNamespaceBinding, QuotaStubLike };

export interface LockstepRoomEnv {
  readonly QUOTA_DO?: QuotaNamespaceBinding | undefined;
}

export interface CatchupQueryOptions {
  readonly ignoreSnapshots?: boolean;
  readonly fromTick?: number;
}

export interface CreateOrJoinRoomOptions {
  readonly creatorIpHash?: string;
}

export interface RoomInspectionSummary<
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  readonly initialized: boolean;
  readonly simVersion: string;
  readonly seed: number;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly matchStatus: TMatchStatus;
  readonly activeTimer: boolean;
  readonly connectedSockets: number;
  readonly connectedPlayerMask: number;
  readonly uploaderSlot: number;
  readonly tickCommandRowCount: number;
  readonly snapshotTicks: readonly number[];
  readonly safeSpots: readonly RoomSafeSpotRecord[];
  readonly desync: RoomDesyncRecord<TSlotLabel> | null;
  readonly inLobby: boolean;
  readonly lobbyReadyMask: number;
  readonly lobbyCountdownMs: number;
  readonly peerLinkStatuses: Readonly<Record<number, PeerLinkStatus>>;
}

export interface UploadSnapshotRpcResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

export interface LockstepSnapshotHeaderView<TConfig> {
  readonly seed: number;
  readonly tick: number;
  readonly config: TConfig;
}

export interface LockstepCustomFrameContext<
  TConfig extends BaseSimConfig,
  TMatchStatus extends number = number,
> {
  readonly ws: WebSocket;
  readonly attachment: SocketAttachment;
  readonly roomId: string;
  readonly seed: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly matchStatus: TMatchStatus;
  readonly endedMatchContinueEnabled: boolean;
  readonly hasActiveDesync: boolean;
  requirePlayerRole(unauthorizedMessage: string): boolean;
  sendBinary(targetWs: WebSocket, bytes: Uint8Array): void;
  sendError(errorCode: number, message: string): void;
  broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void;
  setPausedStateSync(nextPaused: boolean, actorSlot: number): void;
  enableEndedMatchContinueSync(actorSlot: number): void;
  resetRoomSync(input: {
    readonly actorSlot: number;
    readonly seed: number;
    readonly config: TConfig;
    readonly paused: boolean;
    readonly enterLobby?: boolean;
  }): void;
}

export interface LockstepPeerDisconnectContext<TConfig extends BaseSimConfig> {
  readonly ws: WebSocket;
  readonly slot: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly currentTick: number;
  broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void;
}

export interface GameLockstepAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  readonly simVersion: string;
  readonly activeMatchStatus: TMatchStatus;
  readonly defaultTickHz?: number;
  readonly metaPersistIntervalTicks?: number;
  readonly defaultWaitingRoom?: boolean;
  readonly lobbyPolicy?: LobbyLaunchPolicy<TConfig>;
  readonly peerLinkPolicy?: PeerLinkRoomPolicy;
  readonly peerLinkThresholds?: Partial<PeerLinkThresholds>;
  readonly nowMs?: () => number;
  readonly protocol: LockstepProtocolCodec<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    unknown
  >;
  createDefaultConfig(): TConfig;
  createRoomConfig(request: TJoinReq): TConfig;
  validateLobbyConfig?(
    nextConfig: TConfig,
    ctx: LobbyConfigValidationContext<TConfig>,
  ): TConfig;
  getPlayerCount(config: TConfig): number;
  configsEqual(a: TConfig, b: TConfig): boolean;
  stampIngressCommand(
    cmd: TCmd,
    tick: number,
    seq: number,
    playerSlot: number,
    config: TConfig,
  ): TCmd;
  inspectSnapshotHeader(
    stateBlob: Uint8Array,
    expectedSimVersion: string,
  ): LockstepSnapshotHeaderView<TConfig>;
  encodeReplayCommandStream(
    commands: readonly TCmd[],
    config: TConfig,
  ): Uint8Array;
  mergePausedCommands?(
    existingPending: readonly TCmd[],
    incomingStamped: readonly TCmd[],
    config: TConfig,
  ): { readonly nextPending: readonly TCmd[]; readonly changed: boolean };
  handleCustomFrame?(
    frame: TCustomC2S,
    ctx: LockstepCustomFrameContext<TConfig, TMatchStatus>,
  ): void;
  onPeerDisconnect?(ctx: LockstepPeerDisconnectContext<TConfig>): void;
  onPeerLinkTransition?(
    slot: number,
    nextState: PeerLinkStatus,
    tick: number,
    config: TConfig,
  ): readonly TCmd[] | null;
  onRoomReset?(config: TConfig): void;
}

interface PeerHeartbeatReport<TMatchStatus extends number> {
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
}

export const CLOCK_PING_COOLDOWN_MS = 250 as const;

/**
 * Reusable SQLite-backed Cloudflare Durable Object implementing deterministic lockstep
 * Command-Relay with Hybrid Active Metronome + Clean WebSocket Hibernation (`0` `setAlarm()`,
 * `0` ambient `Env`, lazy SQLite schema init, and `transactionSync()` truncate-on-rewind).
 */
export class LockstepRoomDO<
  TEnv extends LockstepRoomEnv,
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> extends DurableObject<TEnv> {
  protected readonly adapter: GameLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;

  private readonly store: RoomSqlStore;
  private readonly quotaTracker: RoomQuotaTracker;
  private readonly metronome: RoomMetronome;
  private readonly lobby: RoomLobbyController<TConfig>;
  private readonly rewindVote: RoomRewindVoteState;
  private readonly peerLinkTracker: ServerPeerLinkTracker;

  private initialized = false;
  private roomIdLabel = 'room';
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
  private pendingRoomInit: Promise<void> | null = null;

  private readonly socketAttachments = new Map<WebSocket, SocketAttachment>();
  private readonly supersededSockets = new WeakSet<WebSocket>();
  private readonly lastClockPingBySocket = new WeakMap<WebSocket, number>();
  private readonly tickHeartbeats = new Map<
    number,
    Map<number, PeerHeartbeatReport<TMatchStatus>>
  >();
  private activeDesync: RoomDesyncRecord<TSlotLabel> | null = null;

  public constructor(
    ctx: DurableObjectState,
    env: TEnv,
    adapter: GameLockstepAdapter<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ) {
    super(ctx, env);
    this.adapter = adapter;
    this.simVersion = adapter.simVersion;
    this.roomConfig = adapter.createDefaultConfig();
    this.matchStatus = adapter.activeMatchStatus;

    this.store = new RoomSqlStore(this.ctx.storage.sql, (fn) =>
      this.ctx.storage.transactionSync(fn),
    );
    this.peerLinkTracker = new ServerPeerLinkTracker(adapter.peerLinkThresholds);
    this.quotaTracker = new RoomQuotaTracker({
      getQuotaBinding: () => this.env.QUOTA_DO,
      getRoomIdLabel: () => this.roomIdLabel,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
    this.metronome = new RoomMetronome({
      resolveTickHz: () => this.resolveRoomTickHz(),
      shouldRun: () => this.shouldRunMetronome(),
      onStepTick: () => this.closeNextTickSync(),
      onStop: (persistMeta) => {
        this.peerLinkTracker.setActiveTicking(false, this.nowMs());
        if (persistMeta && this.initialized) {
          this.persistRoomMetaSync();
        }
        this.quotaTracker.flush();
      },
    });
    const validateLobby = adapter.validateLobbyConfig;
    this.lobby = new RoomLobbyController<TConfig>({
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
      getConnectedPlayerMask: (excludeWs) =>
        this.getConnectedPlayerMask(excludeWs),
      getConnectedPlayerCount: (excludeWs) =>
        this.getConnectedPlayerCount(excludeWs),
      getDesignatedUploaderSlot: () => this.getDesignatedUploaderSlot(),
      nowMs: () => this.nowMs(),
      requirePlayerRole: (ws, attachment, msg) =>
        this.requirePlayerRole(ws, attachment, msg),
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
      sendBinary: (ws, bytes) => this.sendBinarySafe(ws, bytes),
      broadcastBinary: (bytes, excludeWs) =>
        this.broadcastBinary(bytes, excludeWs),
      persistLobbyColumns: (inLobby, readyMask, launchAtMs) =>
        this.store.updateLobbyColumns(inLobby, readyMask, launchAtMs),
      commitLobbyConfig: (nextSeed, validatedConfig, nextConfigBlob) => {
        this.ctx.storage.transactionSync(() => {
          this.store.applyLobbyConfigUpdate(nextSeed, nextConfigBlob);
        });
        this.seed = nextSeed;
        this.roomConfig = validatedConfig;
        this.tickHeartbeats.clear();
      },
      onMatchLaunch: (actorSlot) => {
        this.paused = false;
        this.pausedBySlot = 0;
        this.ctx.storage.transactionSync(() => {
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

    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        adapter.protocol.keepalivePing,
        adapter.protocol.keepalivePong,
      ),
    );
    ctx.blockConcurrencyWhile(async () => {
      this.rehydrateFromStorageSync();
    });
  }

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

  private rehydrateFromStorageSync(): void {
    const maxPlayers = this.adapter.protocol.maxPlayers;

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
        } else {
          this.pendingCommands = [];
          this.nextPendingSeq = 0;
        }

        this.activeDesync = this.store.readRoomDesync(
          branchId,
          this.adapter.protocol.digestSlotLabels,
        );

        const rewindRow = this.store.readRewindProposal();
        if (this.rewindVote.rehydrate(rewindRow, branchId, maxPersistedTick)) {
          this.store.clearRewindProposal();
        }

        if (maxPersistedTick !== meta.currentTick) {
          this.store.updateCurrentTick(maxPersistedTick);
        }
      }
    }

    this.socketAttachments.clear();
    const sockets = this.ctx.getWebSockets();
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws === undefined) continue;
      const parsed = parseSocketAttachment(ws.deserializeAttachment(), maxPlayers);
      if (parsed !== null) {
        this.socketAttachments.set(ws, parsed);
      }
    }

    this.lobby.reconcileAfterRehydrate();
    const rehydratedMask = this.getConnectedPlayerMask();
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
        this.quotaTracker.recordDirectRequest();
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
        await this.quotaTracker.assertAndConsumeNewRoom(options.creatorIpHash);
        if (this.initialized) {
          return;
        }
        this.ctx.storage.transactionSync(() => {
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
      this.quotaTracker.recordDirectRequest();
    }

    const sessionToken = generateSessionTokenHex();
    const tokenHash = await sha256TokenBytes(sessionToken);
    const playerUid = crypto.randomUUID();

    if (req?.spectator === true) {
      this.ctx.storage.transactionSync(() => {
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
    this.quotaTracker.recordDirectRequest();
    this.assertInitialized();
    const bundle = this.readCatchupBundleSync(options);
    return this.adapter.protocol.encodeCatchupBundle(bundle);
  }

  public async getRoomInspection(): Promise<
    RoomInspectionSummary<TSlotLabel, TMatchStatus>
  > {
    this.quotaTracker.recordDirectRequest();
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
        connectedSockets: this.getOpenSockets().length,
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
      connectedSockets: this.getOpenSockets().length,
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

  public override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json(
        { error: 'Expected WebSocket Upgrade request' },
        { status: 426 },
      );
    }
    if (!this.initialized) {
      return Response.json(
        { error: 'Room has not been initialized yet; POST /join first' },
        { status: 404 },
      );
    }

    const protoHeader = request.headers.get('Sec-WebSocket-Protocol');
    const wsToken =
      extractWsSessionToken(protoHeader) ??
      extractBearerToken(request.headers.get('Authorization'));
    if (wsToken === null) {
      return Response.json(
        { error: 'Missing session token in Sec-WebSocket-Protocol or Authorization' },
        { status: 401 },
      );
    }

    const identity = await this.authenticateSessionToken(wsToken);
    if (identity === null) {
      return Response.json({ error: 'Invalid room session token' }, { status: 401 });
    }

    const existingSockets = this.getOpenSockets();
    for (let i = 0; i < existingSockets.length; i++) {
      const prevWs = existingSockets[i];
      if (prevWs === undefined) continue;
      const prevAtt = this.readSocketAttachment(prevWs);
      if (prevAtt !== null && prevAtt.playerUid === identity.playerUid) {
        this.supersededSockets.add(prevWs);
        this.clearSocketAttachment(prevWs);
        try {
          prevWs.close(1000, CLOSE_REASON_SUPERSEDED);
        } catch {
          // Ignore already-closing socket
        }
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(identity);
    this.socketAttachments.set(server, identity);

    const connectedMask = this.getConnectedPlayerMask();
    const uploaderSlot = this.getDesignatedUploaderSlot();
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);

    this.sendBinarySafe(
      server,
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
    this.lobby.onSocketConnected(server, identity.slot);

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
        server,
        this.adapter.protocol.encodeServerRewindProposalFrame(
          this.rewindVote.buildActivePayload(this.getConnectedPlayerCount()),
        ),
      );
    }

    if (!this.shouldRunMetronome() && this.pendingCommands.length > 0) {
      this.sendBinarySafe(server, this.encodePendingCommandsFrameSync());
    }

    if (this.activeDesync !== null && this.activeDesync.branchId === this.branchId) {
      this.sendBinarySafe(
        server,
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

    const responseHeaders = new Headers();
    const expectedSubproto = this.adapter.protocol.wsSubprotocol;
    if (protoHeader !== null && protoHeader.includes(expectedSubproto)) {
      responseHeaders.set('Sec-WebSocket-Protocol', expectedSubproto);
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: responseHeaders,
    });
  }

  public override async webSocketMessage(
    ws: WebSocket,
    message: ArrayBuffer | string,
  ): Promise<void> {
    if (!this.initialized) {
      return;
    }
    this.quotaTracker.recordWsMessage();
    if (typeof message === 'string') {
      if (message === this.adapter.protocol.keepalivePing) {
        try {
          ws.send(this.adapter.protocol.keepalivePong);
        } catch {
          // Ignore closed socket
        }
      }
      return;
    }

    const attachment = this.readSocketAttachment(ws);
    if (attachment === null) {
      this.sendBinarySafe(
        ws,
        this.adapter.protocol.encodeServerErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Missing WebSocket attachment',
        ),
      );
      return;
    }

    const bytes = coerceBinaryPayload(message) ?? new Uint8Array(message);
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
        ws,
        this.adapter.protocol.encodeServerErrorFrame(code, msg),
      );
      return;
    }

    if (tagged.kind === 'custom') {
      if (this.adapter.handleCustomFrame === undefined) {
        this.sendBinarySafe(
          ws,
          this.adapter.protocol.encodeServerErrorFrame(
            WS_ERR_BAD_FRAME,
            `Unsupported custom client frame opcode: 0x${tagged.opcode.toString(16)}`,
          ),
        );
        return;
      }
      const customCtx: LockstepCustomFrameContext<TConfig, TMatchStatus> = {
        ws,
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
          this.requirePlayerRole(ws, attachment, unauthorizedMessage),
        sendBinary: (targetWs, payload) => this.sendBinarySafe(targetWs, payload),
        sendError: (errorCode, errorMessage) =>
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(errorCode, errorMessage),
          ),
        broadcastBinary: (payload, excludeWs) =>
          this.broadcastBinary(payload, excludeWs),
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
          ws,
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
            ws,
            attachment,
            'Spectators cannot enqueue simulation commands',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.sendBinarySafe(
            ws,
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
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('disallowed')
            ? WS_ERR_DISALLOWED_CMD
            : WS_ERR_BAD_FRAME;
          this.sendBinarySafe(
            ws,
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
            ws,
            attachment,
            'Spectators cannot report simulation heartbeats',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Match has not started yet',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId || decoded.tick > this.currentTick) {
          return;
        }
        this.handlePeerHeartbeatSync(
          attachment.slot,
          decoded.tick,
          decoded.hashes,
          decoded.matchStatus,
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
            ws,
            attachment,
            'Spectators cannot upload snapshots',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.sendBinarySafe(
            ws,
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
            ws,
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
            ws,
            attachment,
            'Spectators cannot toggle pause',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.sendBinarySafe(
            ws,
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
            ws,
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
            ws,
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
            ws,
            attachment,
            'Spectators cannot vote to rewind',
          )
        ) {
          return;
        }
        if (this.lobby.inLobby) {
          this.sendBinarySafe(
            ws,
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
            ws,
            this.adapter.protocol.encodeServerErrorFrame(WS_ERR_INVALID_REWIND, msg),
          );
        }
        return;
      }

      case 'rewindCancel': {
        if (
          !this.requirePlayerRole(
            ws,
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
            ws,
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
        this.lobby.handleReadyFrame(ws, attachment, decoded.branchId, decoded.ready);
        return;
      }

      case 'lobbyConfig': {
        this.lobby.handleConfigFrame(
          ws,
          attachment,
          decoded.branchId,
          decoded.seed,
          decoded.config,
        );
        return;
      }

      case 'lobbyStart': {
        this.lobby.handleStartFrame(ws, attachment, decoded.branchId);
        return;
      }

      case 'returnToLobby': {
        this.lobby.handleReturnToLobbyFrame(ws, attachment, decoded.branchId);
        return;
      }

      case 'clockPing': {
        if (
          !this.requirePlayerRole(
            ws,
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
        const lastPingMs = this.lastClockPingBySocket.get(ws);
        if (lastPingMs !== undefined && now - lastPingMs < CLOCK_PING_COOLDOWN_MS) {
          return;
        }
        this.lastClockPingBySocket.set(ws, now);
        this.sendBinarySafe(
          ws,
          this.adapter.protocol.encodeServerClockPongFrame({
            branchId: this.branchId,
            seq: decoded.seq,
            clientSendMs: decoded.clientSendMs,
            serverTick: this.currentTick,
          }),
        );
        return;
      }
    }
  }

  public override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.lastClockPingBySocket.delete(ws);
    const attachment = this.readSocketAttachment(ws);
    const wasSuperseded = this.supersededSockets.has(ws);
    this.supersededSockets.delete(ws);
    this.clearSocketAttachment(ws);

    try {
      if (isSendableCloseCode(code)) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {
      // Socket may already be closed on abnormal 1006 disconnect
    }

    if (!this.initialized) {
      this.metronome.stop(false);
      return;
    }

    if (!wasSuperseded && attachment !== null && attachment.slot >= 1) {
      this.adapter.onPeerDisconnect?.({
        ws,
        slot: attachment.slot,
        config: this.roomConfig,
        branchId: this.branchId,
        currentTick: this.currentTick,
        broadcastBinary: (bytes, excludeWs) =>
          this.broadcastBinary(bytes, excludeWs),
      });

      const rewindOutcome = this.rewindVote.onPlayerDisconnect({
        disconnectedSlot: attachment.slot,
        currentBranchId: this.branchId,
        remainingPlayerCount: this.getConnectedPlayerCount(ws),
        remainingPlayerMask: this.getConnectedPlayerMask(ws),
      });
      this.applyRewindVoteOutcomeSync(rewindOutcome, ws);

      if (this.lobby.inLobby) {
        this.lobby.onPlayerDisconnect(attachment.slot, ws);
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
          ws,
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
          this.applyPeerLinkTransitionSync(disconnectTransition, ws);
        }
      }
    }

    const connectedMask = this.getConnectedPlayerMask(ws);
    if (countMaskBits(connectedMask) === 1) {
      this.store.promoteSoleSurvivorSnapshots(connectedMask);
    }
    const uploaderSlot = this.getDesignatedUploaderSlot(ws);
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    this.broadcastBinary(
      this.adapter.protocol.encodeServerPeerRosterFrame({
        connectedMask,
        uploaderSlot,
        playerCount,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
      ws,
    );
    if (!wasSuperseded && attachment !== null) {
      this.broadcastBinary(
        this.encodePlayerDirectoryFrameSync(connectedMask, ws),
        ws,
      );
    }

    this.syncMetronome(ws);
  }

  public override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.webSocketClose(ws, 1011, 'WebSocket transport error', false);
  }

  // --- Internal Synchronous Room Coordination Helpers ---

  private assertInitialized(): void {
    if (!this.initialized) {
      throw createRoomNotInitializedError();
    }
  }

  private nowMs(): number {
    return this.adapter.nowMs !== undefined ? this.adapter.nowMs() : Date.now();
  }

  private requirePlayerRole(
    ws: WebSocket,
    attachment: SocketAttachment,
    unauthorizedMessage: string,
  ): boolean {
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    if (!isActivePlayerAttachment(attachment, playerCount)) {
      this.sendBinarySafe(
        ws,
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

  private async authenticateSessionToken(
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

  private clearSocketAttachment(ws: WebSocket): void {
    this.socketAttachments.delete(ws);
    try {
      ws.serializeAttachment(null);
    } catch {
      // Ignore attachment clear errors on closing sockets
    }
  }

  private readSocketAttachment(ws: WebSocket): SocketAttachment | null {
    const cached = this.socketAttachments.get(ws);
    if (cached !== undefined) {
      return cached;
    }
    const parsed = parseSocketAttachment(
      ws.deserializeAttachment(),
      this.adapter.protocol.maxPlayers,
    );
    if (parsed !== null) {
      this.socketAttachments.set(ws, parsed);
    }
    return parsed;
  }

  private getOpenSockets(excludeWs?: WebSocket): WebSocket[] {
    const all = this.ctx.getWebSockets();
    const open: WebSocket[] = [];
    for (let i = 0; i < all.length; i++) {
      const ws = all[i];
      if (ws === undefined || ws === excludeWs) continue;
      if (ws.readyState === WS_READY_STATE_OPEN) {
        open.push(ws);
      }
    }
    return open;
  }

  private getConnectedPlayerMask(excludeWs?: WebSocket): number {
    let mask = 0;
    const maxPlayers = this.adapter.protocol.maxPlayers;
    const sockets = this.getOpenSockets(excludeWs);
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws === undefined) continue;
      const att = this.readSocketAttachment(ws);
      if (att !== null && att.slot >= 1 && att.slot <= maxPlayers) {
        mask |= 1 << (att.slot - 1);
      }
    }
    return mask;
  }

  private getConnectedPlayerCount(excludeWs?: WebSocket): number {
    return countMaskBits(this.getConnectedPlayerMask(excludeWs));
  }

  private getDesignatedUploaderSlot(excludeWs?: WebSocket): number {
    const mask = this.getConnectedPlayerMask(excludeWs);
    const maxPlayers = this.adapter.protocol.maxPlayers;
    for (let slot = 1; slot <= maxPlayers; slot++) {
      if ((mask & (1 << (slot - 1))) !== 0) {
        return slot;
      }
    }
    return 0;
  }

  private getConnectedSpectatorCount(excludeWs?: WebSocket): number {
    let count = 0;
    const sockets = this.getOpenSockets(excludeWs);
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws === undefined) continue;
      const att = this.readSocketAttachment(ws);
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
    excludeWs?: WebSocket,
  ): Uint8Array {
    return this.adapter.protocol.encodeServerPlayerDirectoryFrame({
      branchId: this.branchId,
      playerCount: this.adapter.getPlayerCount(this.roomConfig),
      spectatorCount: Math.min(255, this.getConnectedSpectatorCount(excludeWs)),
      players: this.readPlayerProfilesSync(connectedMask),
    });
  }

  private getCanonicalPendingCommandsSync(): TCmd[] {
    const targetTick = (this.currentTick + 1) >>> 0;
    return this.pendingCommands.map((cmd, idx) => ({
      ...cmd,
      tick: targetTick,
      seq: idx >>> 0,
    }));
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

  private broadcastPendingCommandsSync(excludeWs?: WebSocket): void {
    this.broadcastBinary(this.encodePendingCommandsFrameSync(), excludeWs);
  }

  private enqueueAuthoritativeCommandsSync(
    playerSlot: number,
    commands: readonly TCmd[],
    excludeWs?: WebSocket,
  ): void {
    if (commands.length === 0) {
      return;
    }
    const targetTick = (this.currentTick + 1) >>> 0;
    const isPausedQueue = !this.shouldRunMetronome(excludeWs);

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
    } else {
      if (this.pendingCommands.length + incomingStamped.length > MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      candidatePending = [...this.pendingCommands, ...incomingStamped];
    }

    const canonicalNext = candidatePending.map((cmd, idx) => ({
      ...cmd,
      tick: targetTick,
      seq: idx >>> 0,
    }));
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
      this.broadcastBinary(pendingFrame, excludeWs);
      return;
    }

    this.pendingCommands = canonicalNext;
    this.nextPendingSeq = canonicalNext.length >>> 0;
  }

  private closeNextTickSync(): void {
    const closedTick = (this.currentTick + 1) >>> 0;
    const queued = this.pendingCommands;

    const commandsForTick: TCmd[] =
      queued.length === 0
        ? []
        : queued.map((cmd, idx) => ({
            ...cmd,
            tick: closedTick,
            seq: idx >>> 0,
          }));

    const { frame, commandsBlob } = this.adapter.protocol.encodeServerTickFrame(
      this.branchId,
      closedTick,
      commandsForTick,
      this.roomConfig,
    );

    const metaInterval = this.resolveMetaPersistIntervalTicks();
    const shouldPersistMetaTick = closedTick % metaInterval === 0;
    if (commandsForTick.length > 0 || shouldPersistMetaTick) {
      this.ctx.storage.transactionSync(() => {
        if (commandsForTick.length > 0) {
          this.store.insertTickCommandsAndClearPending(closedTick, commandsBlob);
        }
        if (shouldPersistMetaTick) {
          this.store.updateCurrentTick(closedTick);
        }
      });
    }

    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.currentTick = closedTick;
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
    excludeWs?: WebSocket,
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
            excludeWs,
          );
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[LockstepRoomDO] onPeerLinkTransition rejected for slot ${transition.slot} (${transition.nextStatus}): ${msg}`,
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
      this.setPausedStateSync(true, 0, excludeWs);
    }
  }

  private shouldRunMetronome(excludeWs?: WebSocket): boolean {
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
    return this.getConnectedPlayerCount(excludeWs) > 0;
  }

  private syncMetronome(excludeWs?: WebSocket): void {
    const running = this.shouldRunMetronome(excludeWs);
    this.peerLinkTracker.setActiveTicking(running, this.nowMs());
    this.metronome.sync(running);
  }

  private persistRoomMetaSync(): void {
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

  protected setPausedStateSync(
    nextPaused: boolean,
    actorSlot: number,
    excludeWs?: WebSocket,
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
    this.syncMetronome(excludeWs);
    this.persistRoomMetaSync();
    this.broadcastBinary(
      this.adapter.protocol.encodeServerPauseStateFrame({
        paused: this.paused,
        matchStatus: this.matchStatus,
        actorSlot,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
      excludeWs,
    );
    if (this.paused && this.pendingCommands.length > 0) {
      this.broadcastPendingCommandsSync(excludeWs);
    }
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
    this.ctx.storage.transactionSync(() => {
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
  ): void {
    let reportsAtTick = this.tickHeartbeats.get(tick);
    if (reportsAtTick === undefined) {
      reportsAtTick = new Map<number, PeerHeartbeatReport<TMatchStatus>>();
      this.tickHeartbeats.set(tick, reportsAtTick);
      if (this.tickHeartbeats.size > 48) {
        const oldestKey = this.tickHeartbeats.keys().next().value;
        if (oldestKey !== undefined) {
          this.tickHeartbeats.delete(oldestKey);
        }
      }
    }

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
    }

    const snapRow = this.store.readSnapshotVerification(this.branchId, tick);
    if (snapRow !== null) {
      const snapRoot = snapRow.rootHash;
      const peerRoot = hashes.root >>> 0;
      if (snapRoot !== peerRoot) {
        this.store.deleteSnapshotAtTick(tick);
        const uploaderRep = reportsAtTick.get(snapRow.uploaderSlot);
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

      const nextMask = snapRow.voterMask | (1 << (slot - 1));
      const neededVotes = computePeerConsensusTarget(this.getConnectedPlayerCount());
      const nextVerified =
        snapRow.verified !== 0 || countMaskBits(nextMask) >= neededVotes ? 1 : 0;
      if (nextMask !== snapRow.voterMask || nextVerified !== snapRow.verified) {
        this.store.updateSnapshotVerification(tick, nextMask, nextVerified);
      }
    }

    reportsAtTick.set(slot, { hashes, matchStatus: reportedStatus });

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
        voterMask |= 1 << (peerSlot - 1);
      }
    }

    const neededVotes = computePeerConsensusTarget(this.getConnectedPlayerCount());
    const verified = countMaskBits(voterMask) >= neededVotes ? 1 : 0;

    this.ctx.storage.transactionSync(() => {
      this.store.upsertSnapshot({
        tick: targetTick,
        branchId: this.branchId,
        uploaderSlot,
        voterMask,
        verified,
        rootHash: rootHash >>> 0,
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
    excludeWs?: WebSocket,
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
          excludeWs,
        );
        return;
      case 'cancelled':
        this.persistRewindProposalSync();
        if (outcome.shouldBroadcast) {
          this.broadcastBinary(
            this.adapter.protocol.encodeServerRewindProposalFrame(
              outcome.proposalPayload,
            ),
            excludeWs,
          );
        }
        return;
      case 'commit':
        this.commitRewindSync(
          outcome.targetTick,
          outcome.nextPaused,
          outcome.actorSlot,
          excludeWs,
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
    const outcome = this.rewindVote.recordVote({
      voterSlot,
      branchId,
      currentBranchId: this.branchId,
      rawTargetTick,
      currentTick: this.currentTick,
      connectedPlayerCount: this.getConnectedPlayerCount(),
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

  protected resetRoomMatchSync(input: {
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
    this.ctx.storage.transactionSync(() => {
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
    this.rewindVote.clear();
    this.tickHeartbeats.clear();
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

  private commitRewindSync(
    targetTick: number,
    nextPaused: boolean,
    actorSlot: number,
    excludeWs?: WebSocket,
  ): number {
    const nextBranchId = (this.branchId + 1) >>> 0;
    const nextPausedBySlot = resolvePausedBySlot(
      nextPaused,
      actorSlot,
      this.adapter.protocol.maxPlayers,
    );
    const activeStatus = this.adapter.activeMatchStatus;

    this.ctx.storage.transactionSync(() => {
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
    this.rewindVote.clear();
    this.tickHeartbeats.clear();
    this.peerLinkTracker.onRewind(
      this.nowMs(),
      this.shouldRunMetronome(excludeWs),
    );

    this.syncMetronome(excludeWs);

    this.broadcastBinary(
      this.adapter.protocol.encodeServerRemoteBranchFrame({
        paused: this.paused,
        actorSlot,
        branchId: this.branchId,
        targetTick: this.currentTick,
      }),
      excludeWs,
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

  protected sendBinarySafe(ws: WebSocket, bytes: Uint8Array): void {
    try {
      ws.send(bytes);
    } catch {
      // Ignore send errors on closing sockets
    }
  }

  protected broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void {
    const sockets = this.getOpenSockets(excludeWs);
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws !== undefined) {
        this.sendBinarySafe(ws, bytes);
      }
    }
  }
}
