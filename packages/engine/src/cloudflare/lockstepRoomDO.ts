import { DurableObject } from 'cloudflare:workers';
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
  decodeRewindReasonCode,
  encodeRewindReasonCode,
  extractWsSessionToken,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  resolveLockstepTickIntervals,
  sanitizeDisplayName,
  toUint8Array,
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
  RoomCatchupRewindProposal,
  RoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
} from '../protocol/index.ts';
import { MAX_COMMANDS_PER_TICK } from '../sim/replayCodec.ts';
import {
  DEFAULT_TICK_HZ,
  tickHzToMs,
  validateTickHz,
} from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  StateDigest,
} from '../sim/types.ts';
import {
  DEFAULT_LOBBY_POLICY,
  evaluateLobbyLaunchPolicy,
} from './lobbyPolicy.ts';
import type {
  LobbyConfigValidationContext,
  LobbyLaunchPolicy,
  LobbyPolicyEvent,
} from './lobbyPolicy.ts';
import type { NewRoomGateResult } from './quotaDO.ts';
import {
  computeMajorityVotesRequired,
  computePeerConsensusTarget,
  createRoomCapacityLimitedError,
  createRoomFullError,
  createRoomNotInitializedError,
  createRoomRateLimitedError,
  createSyntheticRootHashes,
  decodeStoredPauseCode,
  decodeStoredRole,
  encodeBoundedPendingCommandsBlob,
  encodeStoredPauseCode,
  extractBearerToken,
  generateSeedU32,
  generateSessionTokenHex,
  isActivePlayerAttachment,
  isSendableCloseCode,
  maskToSlotSet,
  parseSocketAttachment,
  resolvePausedBySlot,
  sha256TokenBytes,
  slotSetToMask,
  timingSafeEqualBytes,
} from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import {
  clearAllSnapshotsSync,
  clearRoomDesyncSync,
  deleteSnapshotAtTickSync,
  ensureRoomMetaLobbyColumnsSync,
  ensureRoomSchema,
  hasRoomMetaTable,
  promoteSoleSurvivorSnapshotsSync,
  pruneSnapshotsSync,
  readLatestVerifiedSnapshotSync,
  readMaxVerifiedSnapshotTickSync,
  readRoomDesyncSync,
  readSnapshotVerificationSync,
  readVerifiedSnapshotTicksSync,
  truncateAndRebranchSnapshotsSync,
  updateSnapshotVerificationSync,
  upsertRoomDesyncSync,
  upsertSnapshotSync,
} from './roomSchema.ts';

const WS_READY_STATE_OPEN = 1 as const;
const MAX_RETAINED_SPECTATORS = 64 as const;
const QUOTA_WS_FLUSH_THRESHOLD = 200;
const QUOTA_DIRECT_FLUSH_THRESHOLD = 20;

export interface QuotaStubLike {
  tryConsumeNewRoom(ipHash: string, nowMs?: number): Promise<NewRoomGateResult>;
  recordRoomUsage(
    wsMessages: number,
    directRequests?: number,
    nowMs?: number,
  ): Promise<void>;
}

export interface QuotaNamespaceBinding {
  getByName(name: string): QuotaStubLike;
}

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
  onRoomReset?(config: TConfig): void;
}

interface ActiveRewindProposal {
  readonly branchId: number;
  readonly targetTick: number;
  readonly proposerSlot: number;
  pause: boolean | undefined;
  reason: RewindProposalReason | undefined;
  readonly votedSlots: Set<number>;
  readonly declinedSlots: Set<number>;
}

interface PeerHeartbeatReport<TMatchStatus extends number> {
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
}

type RoomMetaRow = {
  sim_version: string;
  seed: number;
  config_blob: ArrayBuffer;
  branch_id: number;
  current_tick: number;
  paused: number;
  paused_by_slot: number;
  match_status: number;
  sandbox_continue: number;
  pending_commands_blob: ArrayBuffer | null;
  in_lobby: number;
  lobby_ready_mask: number;
  lobby_launch_at_ms: number;
};

type MaxSlotRow = {
  max_slot: number | null;
};

type RoomPlayerRow = {
  slot: number;
  player_uid: string;
  role: string;
  token_sha256: ArrayBuffer;
  display_name: string;
};

type RoomPlayerProfileSqlRow = {
  slot: number;
  role: string;
  display_name: string;
};

type RewindProposalSqlRow = {
  branch_id: number;
  target_tick: number;
  proposer_slot: number;
  pause_code: number;
  reason_code: number;
  voted_mask: number;
  declined_mask: number;
};

type RoomSpectatorRow = {
  player_uid: string;
  token_sha256: ArrayBuffer;
};

type MaxTickRow = {
  max_tick: number | null;
};

type CountRow = {
  cnt: number;
};

type TickCommandSqlRow = {
  tick: number;
  commands_blob: ArrayBuffer;
};

type SafeSpotSqlRow = {
  id: number;
  branch_id: number;
  tick: number;
  reason: string;
  created_at: number;
};

type InsertedIdRow = {
  id: number;
};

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
  private inLobby = false;
  private lobbyReadyMask = 0;
  private lobbyLaunchAtMs = 0;

  private pendingCommands: TCmd[] = [];
  private nextPendingSeq = 0;

  private metronomeTimer: ReturnType<typeof setTimeout> | null = null;
  private lobbyCountdownTimer: ReturnType<typeof setTimeout> | null = null;
  private tickHz: number;
  private tickMs: number;
  private metronomeAnchorMs = 0;
  private metronomeStepCount = 0;
  private nextTickDeadlineMs = 0;
  private unreportedWsMessages = 0;
  private unreportedDirectRequests = 0;
  private pendingRoomInit: Promise<void> | null = null;

  private readonly socketAttachments = new Map<WebSocket, SocketAttachment>();
  private readonly supersededSockets = new WeakSet<WebSocket>();
  private readonly lastClockPingBySocket = new WeakMap<WebSocket, number>();
  private readonly tickHeartbeats = new Map<
    number,
    Map<number, PeerHeartbeatReport<TMatchStatus>>
  >();
  private rewindProposal: ActiveRewindProposal | null = null;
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
    this.tickHz = validateTickHz(
      this.roomConfig.tickHz ?? adapter.defaultTickHz ?? DEFAULT_TICK_HZ,
    );
    this.tickMs = tickHzToMs(this.tickHz);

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
    const sql = this.ctx.storage.sql;
    const maxPlayers = this.adapter.protocol.maxPlayers;

    if (hasRoomMetaTable(sql)) {
      ensureRoomMetaLobbyColumnsSync(sql);
      const meta = sql
        .exec<RoomMetaRow>(
          `SELECT sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
                  match_status, sandbox_continue, pending_commands_blob,
                  in_lobby, lobby_ready_mask, lobby_launch_at_ms
           FROM room_meta WHERE id = 1`,
        )
        .toArray()[0];
      if (meta !== undefined) {
        const config = this.adapter.protocol.decodeConfig(
          toUint8Array(meta.config_blob),
        );
        const branchId = meta.branch_id >>> 0;
        const maxCmdRow = sql
          .exec<MaxTickRow>('SELECT MAX(tick) AS max_tick FROM tick_commands')
          .toArray()[0];
        const maxSnapTick = readMaxVerifiedSnapshotTickSync(sql, branchId);
        const maxPersistedTick = Math.max(
          meta.current_tick >>> 0,
          (maxCmdRow?.max_tick ?? 0) >>> 0,
          maxSnapTick,
        ) >>> 0;

        this.initialized = true;
        this.simVersion = meta.sim_version;
        this.seed = meta.seed >>> 0;
        this.roomConfig = config;
        this.branchId = branchId;
        this.currentTick = maxPersistedTick;
        this.paused = meta.paused !== 0;
        this.pausedBySlot = resolvePausedBySlot(
          this.paused,
          meta.paused_by_slot >>> 0,
          maxPlayers,
        );
        this.matchStatus = this.decodeStoredMatchStatus(meta.match_status);
        this.endedMatchContinueEnabled = meta.sandbox_continue !== 0;
        this.inLobby = meta.in_lobby !== 0 && maxPersistedTick === 0;
        this.lobbyReadyMask = this.inLobby ? (meta.lobby_ready_mask & 0xff) : 0;
        this.lobbyLaunchAtMs =
          this.inLobby && meta.lobby_launch_at_ms > 0
            ? Math.trunc(meta.lobby_launch_at_ms)
            : 0;

        if (meta.pending_commands_blob !== null) {
          const restored = this.adapter.protocol.decodeTickCommands(
            toUint8Array(meta.pending_commands_blob),
            (maxPersistedTick + 1) >>> 0,
            config,
          );
          this.pendingCommands = restored;
          this.nextPendingSeq = restored.length >>> 0;
        } else {
          this.pendingCommands = [];
          this.nextPendingSeq = 0;
        }

        this.activeDesync = readRoomDesyncSync(
          sql,
          branchId,
          this.adapter.protocol.digestSlotLabels,
        );

        const rewindRow = sql
          .exec<RewindProposalSqlRow>(
            `SELECT branch_id, target_tick, proposer_slot, pause_code, reason_code,
                    voted_mask, declined_mask
             FROM room_rewind_proposal WHERE id = 1`,
          )
          .toArray()[0];
        if (
          rewindRow !== undefined &&
          (rewindRow.branch_id >>> 0) === branchId &&
          (rewindRow.target_tick >>> 0) <= maxPersistedTick &&
          rewindRow.proposer_slot >= 1 &&
          rewindRow.proposer_slot <= maxPlayers
        ) {
          let parsedReason: RewindProposalReason | undefined;
          try {
            parsedReason = decodeRewindReasonCode(rewindRow.reason_code);
          } catch {
            parsedReason = undefined;
          }
          const votedSlots = maskToSlotSet(rewindRow.voted_mask, maxPlayers);
          if (votedSlots.size === 0) {
            this.rewindProposal = null;
            sql.exec('DELETE FROM room_rewind_proposal');
          } else {
            this.rewindProposal = {
              branchId,
              targetTick: rewindRow.target_tick >>> 0,
              proposerSlot: rewindRow.proposer_slot,
              pause: decodeStoredPauseCode(rewindRow.pause_code),
              reason: parsedReason,
              votedSlots,
              declinedSlots: maskToSlotSet(rewindRow.declined_mask, maxPlayers),
            };
          }
        } else {
          this.rewindProposal = null;
          if (rewindRow !== undefined) {
            sql.exec('DELETE FROM room_rewind_proposal');
          }
        }

        if (maxPersistedTick !== (meta.current_tick >>> 0)) {
          sql.exec(
            'UPDATE room_meta SET current_tick = ? WHERE id = 1',
            maxPersistedTick,
          );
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

    if (this.initialized && this.inLobby) {
      const connectedMask = this.getConnectedPlayerMask();
      const connectedCount = countMaskBits(connectedMask);
      const maskedReady = this.lobbyReadyMask & connectedMask;
      if (connectedCount === 0) {
        if (this.lobbyLaunchAtMs > 0 || maskedReady !== this.lobbyReadyMask) {
          this.lobbyReadyMask = 0;
          this.lobbyLaunchAtMs = 0;
          this.persistLobbyColumnsSync();
        }
      } else {
        if (maskedReady !== this.lobbyReadyMask) {
          this.lobbyReadyMask = maskedReady;
          if (maskedReady === 0 && this.lobbyLaunchAtMs > 0) {
            this.lobbyLaunchAtMs = 0;
          }
          this.persistLobbyColumnsSync();
        }
        if (this.lobbyLaunchAtMs > 0) {
          const remainingMs = this.lobbyLaunchAtMs - this.nowMs();
          if (remainingMs <= 0) {
            this.launchLobbyMatchSync(0);
          } else {
            this.scheduleLobbyCountdownTimer(remainingMs);
          }
        }
      }
    }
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
        this.recordDirectRequestForQuota();
        if (
          existing.slot >= 1 &&
          existing.role !== 'spectator' &&
          req.displayName !== undefined
        ) {
          const cleanName = sanitizeDisplayName(req.displayName);
          if (cleanName !== null) {
            this.ctx.storage.sql.exec(
              'UPDATE room_players SET display_name = ? WHERE slot = ?',
              cleanName,
              existing.slot,
            );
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
        await this.assertAndConsumeNewRoomQuota(options.creatorIpHash);
        if (this.initialized) {
          return;
        }
        this.ctx.storage.transactionSync(() => {
          const sql = this.ctx.storage.sql;
          ensureRoomSchema(sql);
          sql.exec(
            `INSERT INTO room_meta (
               id, sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
               match_status, in_lobby, lobby_ready_mask, lobby_launch_at_ms
             ) VALUES (1, ?, ?, ?, 0, 0, ?, 0, ?, ?, 0, 0)`,
            this.adapter.simVersion,
            seed,
            configBlob,
            initialPaused ? 1 : 0,
            activeStatus,
            startInLobby ? 1 : 0,
          );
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
        this.inLobby = startInLobby;
        this.lobbyReadyMask = 0;
        this.lobbyLaunchAtMs = 0;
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
      this.recordDirectRequestForQuota();
    }

    const sessionToken = generateSessionTokenHex();
    const tokenHash = await sha256TokenBytes(sessionToken);
    const playerUid = crypto.randomUUID();

    if (req?.spectator === true) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          'INSERT INTO room_spectators (player_uid, token_sha256) VALUES (?, ?)',
          playerUid,
          tokenHash,
        );
        this.pruneSpectatorsSync();
      });
      return this.buildJoinResponse(roomId, 0, playerUid, sessionToken, 'spectator');
    }

    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    const takenRows = this.ctx.storage.sql
      .exec<{ slot: number }>('SELECT slot FROM room_players ORDER BY slot ASC')
      .toArray();
    const takenSlots = new Set<number>();
    for (let i = 0; i < takenRows.length; i++) {
      const s = takenRows[i]?.slot;
      if (s !== undefined) takenSlots.add(s);
    }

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
    this.ctx.storage.sql.exec(
      `INSERT INTO room_players (slot, player_uid, role, token_sha256, display_name)
       VALUES (?, ?, ?, ?, ?)`,
      assignedSlot,
      playerUid,
      role,
      tokenHash,
      displayName,
    );

    return this.buildJoinResponse(roomId, assignedSlot, playerUid, sessionToken, role);
  }

  public async getCatchupBundleBytes(
    options: CatchupQueryOptions = {},
  ): Promise<Uint8Array> {
    this.recordDirectRequestForQuota();
    this.assertInitialized();
    const bundle = this.readCatchupBundleSync(options);
    return this.adapter.protocol.encodeCatchupBundle(bundle);
  }

  public async getRoomInspection(): Promise<
    RoomInspectionSummary<TSlotLabel, TMatchStatus>
  > {
    this.recordDirectRequestForQuota();
    if (!this.initialized) {
      return {
        initialized: false,
        simVersion: this.simVersion,
        seed: this.seed,
        branchId: this.branchId,
        currentTick: this.currentTick,
        paused: this.paused,
        matchStatus: this.matchStatus,
        activeTimer:
          this.metronomeTimer !== null || this.lobbyCountdownTimer !== null,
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
      };
    }

    const sql = this.ctx.storage.sql;
    const cmdCountRow = sql
      .exec<CountRow>('SELECT COUNT(*) AS cnt FROM tick_commands')
      .toArray()[0];

    return {
      initialized: this.initialized,
      simVersion: this.simVersion,
      seed: this.seed,
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      matchStatus: this.matchStatus,
      activeTimer:
        this.metronomeTimer !== null || this.lobbyCountdownTimer !== null,
      connectedSockets: this.getOpenSockets().length,
      connectedPlayerMask: this.getConnectedPlayerMask(),
      uploaderSlot: this.getDesignatedUploaderSlot(),
      tickCommandRowCount: cmdCountRow?.cnt ?? 0,
      snapshotTicks: readVerifiedSnapshotTicksSync(sql),
      safeSpots: this.readSafeSpotsSync(),
      desync: this.activeDesync,
      inLobby: this.inLobby,
      lobbyReadyMask: this.lobbyReadyMask,
      lobbyCountdownMs: this.getCurrentLobbyCountdownMs(),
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
    if (this.inLobby) {
      return { accepted: false, reason: 'Room is in waiting room' };
    }
    return this.acceptPeerSnapshotSync(auth.slot, branchId, tick, rootHash, stateBlob);
  }

  public async exportBugBundle(
    roomId = this.roomIdLabel,
  ): Promise<RoomBugBundle<TSlotLabel>> {
    this.assertInitialized();
    const rows = this.ctx.storage.sql
      .exec<TickCommandSqlRow>(
        'SELECT tick, commands_blob FROM tick_commands WHERE tick <= ? ORDER BY tick ASC',
        this.currentTick,
      )
      .toArray();

    const allCommands: TCmd[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) continue;
      const decoded = this.adapter.protocol.decodeTickCommands(
        toUint8Array(row.commands_blob),
        row.tick >>> 0,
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
      safeSpots: this.readSafeSpotsSync(),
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

    if (this.inLobby) {
      if (identity.slot >= 1) {
        this.applyLobbyPolicySync('join', identity.slot);
      } else {
        this.sendBinarySafe(server, this.encodeLobbyStateFrameSync());
      }
    } else {
      this.sendBinarySafe(server, this.encodeLobbyStateFrameSync());
    }

    if (
      this.rewindProposal !== null &&
      this.rewindProposal.branchId === this.branchId
    ) {
      this.sendBinarySafe(
        server,
        this.encodeActiveRewindProposalFrameSync(this.getConnectedPlayerCount()),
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
    this.unreportedWsMessages++;
    if (this.unreportedWsMessages >= QUOTA_WS_FLUSH_THRESHOLD) {
      this.flushPendingQuotaUsage();
    }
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
        if (this.inLobby) {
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
        if (this.inLobby) {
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
        if (this.inLobby) {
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
        if (!res.accepted && res.reason !== undefined && res.reason !== 'stale_branch') {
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
        if (this.inLobby) {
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
        if (this.inLobby) {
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
        if (
          !this.requirePlayerRole(
            ws,
            attachment,
            'Spectators cannot toggle waiting-room ready state',
          )
        ) {
          return;
        }
        if (!this.inLobby) {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Room is not in waiting room',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        const slotBit = 1 << (attachment.slot - 1);
        this.lobbyReadyMask = decoded.ready
          ? (this.lobbyReadyMask | slotBit) & 0xff
          : this.lobbyReadyMask & ~slotBit & 0xff;
        this.applyLobbyPolicySync('ready', attachment.slot);
        return;
      }

      case 'lobbyConfig': {
        if (attachment.slot !== 1 || attachment.role !== 'host') {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Only the room host can update waiting-room settings',
            ),
          );
          return;
        }
        if (!this.inLobby) {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Waiting-room settings can only be edited before launch',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        this.handleLobbyConfigUpdateSync(ws, attachment.slot, decoded.seed, decoded.config);
        return;
      }

      case 'lobbyStart': {
        if (attachment.slot !== 1 || attachment.role !== 'host') {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Only the room host can launch the match',
            ),
          );
          return;
        }
        if (!this.inLobby) {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Room is not in waiting room',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        const launched = this.applyLobbyPolicySync('host_start', attachment.slot);
        if (!launched) {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_INVALID_LOBBY,
              'Waiting for players to ready up before launching',
            ),
          );
        }
        return;
      }

      case 'returnToLobby': {
        if (attachment.slot !== 1 || attachment.role !== 'host') {
          this.sendBinarySafe(
            ws,
            this.adapter.protocol.encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Only the room host can return to the waiting room',
            ),
          );
          return;
        }
        if (this.inLobby) {
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        this.resetRoomMatchSync({
          actorSlot: attachment.slot,
          seed: this.seed,
          config: this.roomConfig,
          paused: true,
          enterLobby: true,
        });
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
      this.stopMetronome(false);
      return;
    }

    const maxPlayers = this.adapter.protocol.maxPlayers;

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

      if (this.rewindProposal !== null) {
        const prop = this.rewindProposal;
        prop.votedSlots.delete(attachment.slot);
        prop.declinedSlots.delete(attachment.slot);
        const remainingPlayers = this.getConnectedPlayerCount(ws);
        const remainingMask = this.getConnectedPlayerMask(ws);
        const votesRequired = computeMajorityVotesRequired(remainingPlayers);
        const declinedRemaining = countMaskBits(
          remainingMask & slotSetToMask(prop.declinedSlots, maxPlayers),
        );
        const possibleYesVotes = remainingPlayers - declinedRemaining;

        if (
          remainingPlayers === 0 ||
          prop.votedSlots.size === 0 ||
          possibleYesVotes < votesRequired
        ) {
          this.rewindProposal = null;
          this.persistRewindProposalSync();
          if (remainingPlayers > 0) {
            this.broadcastBinary(
              this.adapter.protocol.encodeServerRewindProposalFrame({
                proposerSlot: prop.proposerSlot,
                votesRequired,
                votedMask: slotSetToMask(prop.votedSlots, maxPlayers),
                ...(prop.declinedSlots.size > 0
                  ? { declinedMask: slotSetToMask(prop.declinedSlots, maxPlayers) }
                  : {}),
                ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
                ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
                cancelled: true,
                branchId: this.branchId,
                targetTick: prop.targetTick,
              }),
              ws,
            );
          }
        } else if (prop.votedSlots.size >= votesRequired) {
          this.commitRewindSync(
            prop.targetTick,
            prop.pause ?? true,
            prop.proposerSlot,
            ws,
          );
        } else {
          this.persistRewindProposalSync();
          this.broadcastBinary(
            this.encodeActiveRewindProposalFrameSync(remainingPlayers),
            ws,
          );
        }
      }

      if (this.inLobby) {
        const slotBit = 1 << (attachment.slot - 1);
        this.lobbyReadyMask = this.lobbyReadyMask & ~slotBit & 0xff;
        this.applyLobbyPolicySync('disconnect', attachment.slot, ws);
      } else {
        const inserted = this.ctx.storage.sql
          .exec<InsertedIdRow>(
            `INSERT INTO safe_spots (branch_id, tick, reason, created_at)
             VALUES (?, ?, ?, ?)
             RETURNING id`,
            this.branchId,
            this.currentTick,
            formatDisconnectSafeSpotReason(attachment.slot),
            this.nowMs(),
          )
          .one();

        this.pruneSafeSpotsSync();

        this.broadcastBinary(
          this.adapter.protocol.encodeServerSafeSpotFrame({
            disconnectedSlot: attachment.slot,
            safeSpotId: inserted.id >>> 0,
            branchId: this.branchId,
            tick: this.currentTick,
          }),
          ws,
        );
      }
    }

    const connectedMask = this.getConnectedPlayerMask(ws);
    if (countMaskBits(connectedMask) === 1) {
      promoteSoleSurvivorSnapshotsSync(this.ctx.storage.sql, connectedMask);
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

  // --- Internal Synchronous Room Coordination & SQLite Helpers ---

  private assertInitialized(): void {
    if (!this.initialized) {
      throw createRoomNotInitializedError();
    }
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
      ...(this.inLobby ? { inLobby: true } : {}),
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

    const playerRows = this.ctx.storage.sql
      .exec<RoomPlayerRow>(
        'SELECT slot, player_uid, role, token_sha256, display_name FROM room_players ORDER BY slot ASC',
      )
      .toArray();
    for (let i = 0; i < playerRows.length; i++) {
      const row = playerRows[i];
      if (row === undefined) continue;
      if (timingSafeEqualBytes(candidateHash, toUint8Array(row.token_sha256))) {
        return {
          slot: row.slot,
          playerUid: row.player_uid,
          role: decodeStoredRole(row.role),
        };
      }
    }

    const spectatorRow = this.ctx.storage.sql
      .exec<RoomSpectatorRow>(
        'SELECT player_uid, token_sha256 FROM room_spectators WHERE token_sha256 = ? LIMIT 1',
        candidateHash,
      )
      .toArray()[0];
    if (
      spectatorRow !== undefined &&
      timingSafeEqualBytes(candidateHash, toUint8Array(spectatorRow.token_sha256))
    ) {
      return {
        slot: 0,
        playerUid: spectatorRow.player_uid,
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
    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    const rows = this.ctx.storage.sql
      .exec<RoomPlayerProfileSqlRow>(
        'SELECT slot, role, display_name FROM room_players ORDER BY slot ASC',
      )
      .toArray();
    const out: RoomPlayerProfile[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) continue;
      if (row.slot < 1 || row.slot > playerCount) continue;
      out.push({
        slot: row.slot,
        role: row.role === 'host' ? 'host' : 'guest',
        displayName:
          sanitizeDisplayName(row.display_name) ?? formatDefaultPlayerName(row.slot),
        connected: (connectedMask & (1 << (row.slot - 1))) !== 0,
      });
    }
    return out;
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

  private broadcastPendingCommandsSync(): void {
    this.broadcastBinary(this.encodePendingCommandsFrameSync());
  }

  private enqueueAuthoritativeCommandsSync(
    playerSlot: number,
    commands: readonly TCmd[],
  ): void {
    if (commands.length === 0) {
      return;
    }
    const targetTick = (this.currentTick + 1) >>> 0;
    const isPausedQueue = !this.shouldRunMetronome();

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
      this.ctx.storage.sql.exec(
        'UPDATE room_meta SET pending_commands_blob = ? WHERE id = 1',
        pendingBlob,
      );
      this.pendingCommands = canonicalNext;
      this.nextPendingSeq = canonicalNext.length >>> 0;
      this.broadcastBinary(pendingFrame);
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
          this.ctx.storage.sql.exec(
            'INSERT INTO tick_commands (tick, commands_blob) VALUES (?, ?)',
            closedTick,
            commandsBlob,
          );
          this.ctx.storage.sql.exec(
            'UPDATE room_meta SET pending_commands_blob = NULL WHERE id = 1',
          );
        }
        if (shouldPersistMetaTick) {
          this.ctx.storage.sql.exec(
            'UPDATE room_meta SET current_tick = ? WHERE id = 1',
            closedTick,
          );
        }
      });
    }

    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.currentTick = closedTick;
    this.broadcastBinary(frame);
  }

  private shouldRunMetronome(excludeWs?: WebSocket): boolean {
    if (
      !this.initialized ||
      this.inLobby ||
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
    if (this.shouldRunMetronome(excludeWs)) {
      this.ensureMetronome();
    } else {
      this.stopMetronome(true);
    }
  }

  private ensureMetronome(): void {
    if (this.metronomeTimer !== null) {
      return;
    }
    this.tickHz = this.resolveRoomTickHz();
    this.tickMs = tickHzToMs(this.tickHz);
    this.metronomeAnchorMs = performance.now();
    this.metronomeStepCount = 1;
    this.nextTickDeadlineMs = this.metronomeAnchorMs + 1000 / this.tickHz;
    this.scheduleNextMetronomeWake(Math.max(1, Math.ceil(this.tickMs)));
  }

  private scheduleNextMetronomeWake(delayMs: number): void {
    const maxStepsPerWake = 4;
    this.metronomeTimer = setTimeout(() => {
      this.metronomeTimer = null;
      if (!this.shouldRunMetronome()) {
        this.stopMetronome(true);
        return;
      }

      const wakeNow = performance.now();
      let steps = 0;
      do {
        this.closeNextTickSync();
        this.metronomeStepCount++;
        this.nextTickDeadlineMs =
          this.metronomeAnchorMs + (this.metronomeStepCount * 1000) / this.tickHz;
        steps++;
      } while (
        this.shouldRunMetronome() &&
        steps < maxStepsPerWake &&
        wakeNow >= this.nextTickDeadlineMs
      );

      if (!this.shouldRunMetronome()) {
        this.stopMetronome(true);
        return;
      }

      const now = performance.now();
      if (now - this.nextTickDeadlineMs > this.tickMs * maxStepsPerWake) {
        this.metronomeAnchorMs = now;
        this.metronomeStepCount = 1;
        this.nextTickDeadlineMs = now + 1000 / this.tickHz;
      }
      const nextDelay = Math.max(1, Math.ceil(this.nextTickDeadlineMs - now));
      this.scheduleNextMetronomeWake(nextDelay);
    }, delayMs);
  }

  private stopMetronome(persistMeta: boolean): void {
    if (this.metronomeTimer !== null) {
      clearTimeout(this.metronomeTimer);
      this.metronomeTimer = null;
    }
    if (persistMeta && this.initialized) {
      this.persistRoomMetaSync();
    }
    this.flushPendingQuotaUsage();
  }

  private async assertAndConsumeNewRoomQuota(
    creatorIpHash: string | undefined,
  ): Promise<void> {
    if (
      creatorIpHash === undefined ||
      creatorIpHash.length === 0 ||
      this.env.QUOTA_DO === undefined
    ) {
      return;
    }
    let gate;
    try {
      gate = await this.env.QUOTA_DO.getByName('global').tryConsumeNewRoom(
        creatorIpHash,
      );
    } catch (err: unknown) {
      console.error({
        event: 'quota_gate_check_failed',
        roomId: this.roomIdLabel,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!gate.allowed) {
      if (gate.reason === 'ip_daily_limit') {
        throw createRoomRateLimitedError();
      }
      if (gate.reason === 'global_daily_budget') {
        throw createRoomCapacityLimitedError();
      }
    }
  }

  private recordDirectRequestForQuota(): void {
    this.unreportedDirectRequests++;
    if (this.unreportedDirectRequests >= QUOTA_DIRECT_FLUSH_THRESHOLD) {
      this.flushPendingQuotaUsage();
    }
  }

  private flushPendingQuotaUsage(): void {
    const wsDelta = this.unreportedWsMessages;
    const directDelta = this.unreportedDirectRequests;
    if (wsDelta <= 0 && directDelta <= 0) {
      return;
    }
    this.unreportedWsMessages = 0;
    this.unreportedDirectRequests = 0;
    if (this.env.QUOTA_DO === undefined) {
      return;
    }
    const quotaStub = this.env.QUOTA_DO.getByName('global');
    this.ctx.waitUntil(
      quotaStub.recordRoomUsage(wsDelta, directDelta).catch((err: unknown) => {
        console.error({
          event: 'quota_usage_report_failed',
          roomId: this.roomIdLabel,
          wsMessages: wsDelta,
          directRequests: directDelta,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
    );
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
    this.ctx.storage.sql.exec(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
           match_status = ?, sandbox_continue = ?, pending_commands_blob = ?,
           in_lobby = ?, lobby_ready_mask = ?, lobby_launch_at_ms = ?
       WHERE id = 1`,
      this.branchId,
      this.currentTick,
      this.paused ? 1 : 0,
      this.paused ? this.pausedBySlot : 0,
      this.matchStatus,
      this.endedMatchContinueEnabled ? 1 : 0,
      pendingBlob,
      this.inLobby ? 1 : 0,
      this.lobbyReadyMask & 0xff,
      this.lobbyLaunchAtMs,
    );
  }

  private nowMs(): number {
    return this.adapter.nowMs !== undefined ? this.adapter.nowMs() : Date.now();
  }

  private getCurrentLobbyCountdownMs(): number {
    if (!this.inLobby || this.lobbyLaunchAtMs <= 0) {
      return 0;
    }
    return Math.max(0, Math.ceil(this.lobbyLaunchAtMs - this.nowMs())) >>> 0;
  }

  private clearLobbyCountdownTimer(): void {
    if (this.lobbyCountdownTimer !== null) {
      clearTimeout(this.lobbyCountdownTimer);
      this.lobbyCountdownTimer = null;
    }
  }

  private scheduleLobbyCountdownTimer(delayMs: number): void {
    this.clearLobbyCountdownTimer();
    const clampedDelay = Math.max(1, Math.min(3_600_000, Math.ceil(delayMs)));
    this.lobbyCountdownTimer = setTimeout(() => {
      this.lobbyCountdownTimer = null;
      if (!this.initialized || !this.inLobby || this.lobbyLaunchAtMs <= 0) {
        return;
      }
      if (this.getConnectedPlayerCount() === 0) {
        this.lobbyReadyMask = 0;
        this.lobbyLaunchAtMs = 0;
        this.persistLobbyColumnsSync();
        return;
      }
      const remaining = this.lobbyLaunchAtMs - this.nowMs();
      if (remaining > 25) {
        this.scheduleLobbyCountdownTimer(remaining);
        return;
      }
      this.launchLobbyMatchSync(0);
    }, clampedDelay);
  }

  private persistLobbyColumnsSync(): void {
    if (!this.initialized) {
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE room_meta
       SET in_lobby = ?, lobby_ready_mask = ?, lobby_launch_at_ms = ?
       WHERE id = 1`,
      this.inLobby ? 1 : 0,
      this.lobbyReadyMask & 0xff,
      this.lobbyLaunchAtMs,
    );
  }

  private encodeLobbyStateFrameSync(): Uint8Array {
    return this.adapter.protocol.encodeServerLobbyStateFrame({
      branchId: this.branchId,
      inLobby: this.inLobby,
      readyMask: this.lobbyReadyMask & 0xff,
      countdownMs: this.getCurrentLobbyCountdownMs(),
    });
  }

  private getMaxClaimedPlayerSlotSync(): number {
    const row = this.ctx.storage.sql
      .exec<MaxSlotRow>('SELECT MAX(slot) AS max_slot FROM room_players')
      .toArray()[0];
    return row?.max_slot ?? 0;
  }

  private handleLobbyConfigUpdateSync(
    ws: WebSocket,
    actorSlot: number,
    rawSeed: number,
    incomingConfig: TConfig,
  ): void {
    const maxClaimedSlot = this.getMaxClaimedPlayerSlotSync();
    const connectedMask = this.getConnectedPlayerMask();
    let validatedConfig: TConfig;
    try {
      validatedConfig =
        this.adapter.validateLobbyConfig !== undefined
          ? this.adapter.validateLobbyConfig(incomingConfig, {
              currentConfig: this.roomConfig,
              maxClaimedSlot,
              connectedMask,
            })
          : incomingConfig;
      const nextPlayerCount = this.assertValidRoomPlayerCount(validatedConfig);
      if (nextPlayerCount < maxClaimedSlot) {
        throw new RangeError(
          `Cannot shrink playerCount to ${nextPlayerCount} while seat #${maxClaimedSlot} is claimed`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendBinarySafe(
        ws,
        this.adapter.protocol.encodeServerErrorFrame(WS_ERR_INVALID_LOBBY, msg),
      );
      return;
    }

    const prevPlayerCount = this.adapter.getPlayerCount(this.roomConfig);
    const nextPlayerCount = this.adapter.getPlayerCount(validatedConfig);
    const nextSeed = (rawSeed >>> 0) !== 0 ? rawSeed >>> 0 : generateSeedU32();
    const nextConfigBlob = this.adapter.protocol.encodeConfig(validatedConfig);

    this.clearLobbyCountdownTimer();
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        `UPDATE room_meta
         SET seed = ?, config_blob = ?, lobby_ready_mask = 0, lobby_launch_at_ms = 0
         WHERE id = 1`,
        nextSeed,
        nextConfigBlob,
      );
      clearAllSnapshotsSync(sql);
    });

    this.seed = nextSeed;
    this.roomConfig = validatedConfig;
    this.tickHz = this.resolveRoomTickHz(validatedConfig);
    this.tickMs = tickHzToMs(this.tickHz);
    this.tickHeartbeats.clear();
    this.lobbyReadyMask = 0;
    this.lobbyLaunchAtMs = 0;

    this.broadcastBinary(
      this.adapter.protocol.encodeServerLobbyConfigFrame({
        actorSlot,
        branchId: this.branchId,
        seed: this.seed,
        config: this.roomConfig,
      }),
    );
    this.applyLobbyPolicySync('config', actorSlot);

    if (nextPlayerCount !== prevPlayerCount) {
      const uploaderSlot = this.getDesignatedUploaderSlot();
      this.broadcastBinary(
        this.adapter.protocol.encodeServerPeerRosterFrame({
          connectedMask,
          uploaderSlot,
          playerCount: nextPlayerCount,
          branchId: this.branchId,
          currentTick: this.currentTick,
        }),
      );
      this.broadcastBinary(this.encodePlayerDirectoryFrameSync(connectedMask));
    }
  }

  /**
   * Evaluates the adapter's pluggable `LobbyLaunchPolicy` and returns `true` when the
   * waiting room transitioned to active match playback (`launch`) or updated cleanly.
   */
  private applyLobbyPolicySync(
    event: LobbyPolicyEvent,
    actorSlot: number,
    excludeWs?: WebSocket,
  ): boolean {
    if (!this.inLobby) {
      return false;
    }
    const connectedMask = this.getConnectedPlayerMask(excludeWs);
    const connectedCount = countMaskBits(connectedMask);
    this.lobbyReadyMask = this.lobbyReadyMask & connectedMask & 0xff;

    if (connectedCount === 0) {
      this.clearLobbyCountdownTimer();
      this.lobbyReadyMask = 0;
      this.lobbyLaunchAtMs = 0;
      this.persistLobbyColumnsSync();
      return false;
    }

    const playerCount = this.adapter.getPlayerCount(this.roomConfig);
    const readyCount = countMaskBits(this.lobbyReadyMask);
    const allConnectedReady =
      connectedCount > 0 && (this.lobbyReadyMask & connectedMask) === connectedMask;
    const allSeatsFilledAndReady =
      connectedCount >= playerCount && allConnectedReady;
    const currentCountdownMs = this.getCurrentLobbyCountdownMs();
    const policy = this.adapter.lobbyPolicy ?? DEFAULT_LOBBY_POLICY;

    const decision = evaluateLobbyLaunchPolicy(policy, {
      config: this.roomConfig,
      playerCount,
      connectedMask,
      connectedCount,
      readyMask: this.lobbyReadyMask,
      readyCount,
      allConnectedReady,
      allSeatsFilledAndReady,
      currentCountdownMs,
      event,
      actorSlot,
    });

    if (decision.action === 'launch') {
      this.launchLobbyMatchSync(actorSlot);
      return true;
    }

    if (decision.action === 'countdown') {
      const nextCountdownMs = Math.max(
        1,
        Math.min(3_600_000, Math.trunc(decision.countdownMs ?? 1)),
      );
      this.lobbyLaunchAtMs = this.nowMs() + nextCountdownMs;
      this.scheduleLobbyCountdownTimer(nextCountdownMs);
      this.persistLobbyColumnsSync();
      this.broadcastBinary(this.encodeLobbyStateFrameSync(), excludeWs);
      return event !== 'host_start';
    }

    this.clearLobbyCountdownTimer();
    this.lobbyLaunchAtMs = 0;
    this.persistLobbyColumnsSync();
    this.broadcastBinary(this.encodeLobbyStateFrameSync(), excludeWs);
    return event !== 'host_start';
  }

  private launchLobbyMatchSync(actorSlot: number): void {
    if (!this.inLobby) {
      return;
    }
    this.clearLobbyCountdownTimer();
    this.inLobby = false;
    this.lobbyReadyMask = 0;
    this.lobbyLaunchAtMs = 0;
    this.paused = false;
    this.pausedBySlot = 0;
    this.ctx.storage.transactionSync(() => {
      this.persistRoomMetaSync();
    });
    this.broadcastBinary(this.encodeLobbyStateFrameSync());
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
  }

  protected setPausedStateSync(nextPaused: boolean, actorSlot: number): void {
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
    this.syncMetronome();
    this.persistRoomMetaSync();
    this.broadcastBinary(
      this.adapter.protocol.encodeServerPauseStateFrame({
        paused: this.paused,
        matchStatus: this.matchStatus,
        actorSlot,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
    );
    if (this.paused && this.pendingCommands.length > 0) {
      this.broadcastPendingCommandsSync();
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
      upsertRoomDesyncSync(this.ctx.storage.sql, desyncRecord);
      this.persistRoomMetaSync();
    });
    this.stopMetronome(false);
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
    const sql = this.ctx.storage.sql;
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
        deleteSnapshotAtTickSync(sql, tick);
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

    const snapRow = readSnapshotVerificationSync(sql, this.branchId, tick);
    if (snapRow !== null) {
      const snapRoot = snapRow.rootHash;
      const peerRoot = hashes.root >>> 0;
      if (snapRoot !== peerRoot) {
        deleteSnapshotAtTickSync(sql, tick);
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
        updateSnapshotVerificationSync(sql, tick, nextMask, nextVerified);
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
        this.stopMetronome(true);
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
    const sql = this.ctx.storage.sql;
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
            deleteSnapshotAtTickSync(sql, targetTick);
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
      upsertSnapshotSync(sql, {
        tick: targetTick,
        branchId: this.branchId,
        uploaderSlot,
        voterMask,
        verified,
        rootHash: rootHash >>> 0,
        stateBlob,
      });
      sql.exec(
        'UPDATE room_meta SET current_tick = ? WHERE id = 1',
        this.currentTick,
      );
      pruneSnapshotsSync(sql);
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
    const prop = this.rewindProposal;
    if (prop === null) {
      this.ctx.storage.sql.exec('DELETE FROM room_rewind_proposal');
      return;
    }
    const maxPlayers = this.adapter.protocol.maxPlayers;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO room_rewind_proposal (
         id, branch_id, target_tick, proposer_slot, pause_code, reason_code,
         voted_mask, declined_mask
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
      prop.branchId,
      prop.targetTick,
      prop.proposerSlot,
      encodeStoredPauseCode(prop.pause),
      encodeRewindReasonCode(prop.reason),
      slotSetToMask(prop.votedSlots, maxPlayers),
      slotSetToMask(prop.declinedSlots, maxPlayers),
    );
  }

  private encodeActiveRewindProposalFrameSync(activePlayers: number): Uint8Array {
    const prop = this.rewindProposal;
    if (prop === null) {
      throw new Error('No active rewindProposal');
    }
    const maxPlayers = this.adapter.protocol.maxPlayers;
    const votesRequired = computeMajorityVotesRequired(activePlayers);
    const votedMask = slotSetToMask(prop.votedSlots, maxPlayers);
    const declinedMask = slotSetToMask(prop.declinedSlots, maxPlayers);
    return this.adapter.protocol.encodeServerRewindProposalFrame({
      proposerSlot: prop.proposerSlot,
      votesRequired,
      votedMask,
      ...(declinedMask !== 0 ? { declinedMask } : {}),
      ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
      ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
      branchId: prop.branchId,
      targetTick: prop.targetTick,
    });
  }

  private processRewindVoteSync(
    voterSlot: number,
    branchId: number,
    rawTargetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): void {
    if ((branchId >>> 0) !== this.branchId) {
      return;
    }
    if (
      !Number.isInteger(rawTargetTick) ||
      rawTargetTick < 0 ||
      rawTargetTick > this.currentTick
    ) {
      throw new RangeError(
        `Invalid rewind targetTick ${rawTargetTick} (valid range 0..${this.currentTick})`,
      );
    }

    const targetTick = rawTargetTick >>> 0;
    const activePlayers = Math.max(1, this.getConnectedPlayerCount());
    const votesRequired = computeMajorityVotesRequired(activePlayers);

    if (
      this.rewindProposal === null ||
      this.rewindProposal.branchId !== this.branchId ||
      this.rewindProposal.targetTick !== targetTick
    ) {
      this.rewindProposal = {
        branchId: this.branchId,
        targetTick,
        proposerSlot: voterSlot,
        pause,
        reason,
        votedSlots: new Set<number>([voterSlot]),
        declinedSlots: new Set<number>(),
      };
    } else {
      this.rewindProposal.declinedSlots.delete(voterSlot);
      this.rewindProposal.votedSlots.add(voterSlot);
      if (pause !== undefined) {
        this.rewindProposal.pause = pause;
      }
      if (reason !== undefined && this.rewindProposal.reason === undefined) {
        this.rewindProposal.reason = reason;
      }
    }

    if (this.rewindProposal.votedSlots.size < votesRequired) {
      this.persistRewindProposalSync();
      this.broadcastBinary(this.encodeActiveRewindProposalFrameSync(activePlayers));
      return;
    }

    const nextPaused = this.rewindProposal.pause ?? true;
    this.commitRewindSync(targetTick, nextPaused, voterSlot);
  }

  private processRewindCancelSync(actorSlot: number, branchId: number): void {
    if (
      (branchId >>> 0) !== this.branchId ||
      this.rewindProposal === null ||
      this.rewindProposal.branchId !== this.branchId
    ) {
      return;
    }
    const prop = this.rewindProposal;
    const maxPlayers = this.adapter.protocol.maxPlayers;
    const activePlayers = Math.max(1, this.getConnectedPlayerCount());
    const votesRequired = computeMajorityVotesRequired(activePlayers);

    if (actorSlot === prop.proposerSlot) {
      this.rewindProposal = null;
      this.persistRewindProposalSync();
      this.broadcastBinary(
        this.adapter.protocol.encodeServerRewindProposalFrame({
          proposerSlot: prop.proposerSlot,
          votesRequired,
          votedMask: 0,
          ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
          ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
          cancelled: true,
          branchId: this.branchId,
          targetTick: prop.targetTick,
        }),
      );
      return;
    }

    prop.votedSlots.delete(actorSlot);
    prop.declinedSlots.add(actorSlot);
    const connectedMask = this.getConnectedPlayerMask();
    const declinedMask = slotSetToMask(prop.declinedSlots, maxPlayers);
    const declinedConnected = countMaskBits(connectedMask & declinedMask);
    const possibleYesVotes = activePlayers - declinedConnected;

    if (prop.votedSlots.size === 0 || possibleYesVotes < votesRequired) {
      this.rewindProposal = null;
      this.persistRewindProposalSync();
      this.broadcastBinary(
        this.adapter.protocol.encodeServerRewindProposalFrame({
          proposerSlot: prop.proposerSlot,
          votesRequired,
          votedMask: slotSetToMask(prop.votedSlots, maxPlayers),
          ...(declinedMask !== 0 ? { declinedMask } : {}),
          ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
          ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
          cancelled: true,
          branchId: this.branchId,
          targetTick: prop.targetTick,
        }),
      );
      return;
    }

    this.persistRewindProposalSync();
    this.broadcastBinary(this.encodeActiveRewindProposalFrameSync(activePlayers));
  }

  private dismissSafeSpotSync(safeSpotId: number): void {
    const cleanId = safeSpotId >>> 0;
    this.ctx.storage.sql.exec('DELETE FROM safe_spots WHERE id = ?', cleanId);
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

    this.clearLobbyCountdownTimer();
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        `UPDATE room_meta
         SET seed = ?, config_blob = ?, branch_id = ?, current_tick = 0,
            paused = ?, paused_by_slot = ?, match_status = ?,
            sandbox_continue = 0, pending_commands_blob = NULL,
            in_lobby = ?, lobby_ready_mask = 0, lobby_launch_at_ms = 0
         WHERE id = 1`,
        nextSeed,
        nextConfigBlob,
        nextBranchId,
        nextPaused ? 1 : 0,
        nextPausedBySlot,
        activeStatus,
        enterLobby ? 1 : 0,
      );
      clearRoomDesyncSync(sql);
      sql.exec('DELETE FROM room_rewind_proposal');
      sql.exec('DELETE FROM tick_commands');
      clearAllSnapshotsSync(sql);
      sql.exec('DELETE FROM safe_spots');
    });

    this.seed = nextSeed;
    this.roomConfig = input.config;
    this.branchId = nextBranchId;
    this.currentTick = 0;
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = activeStatus;
    this.endedMatchContinueEnabled = false;
    this.inLobby = enterLobby;
    this.lobbyReadyMask = 0;
    this.lobbyLaunchAtMs = 0;
    this.activeDesync = null;
    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.rewindProposal = null;
    this.tickHeartbeats.clear();
    this.adapter.onRoomReset?.(input.config);

    // Restart metronome if needed so any tickHz change takes effect immediately
    if (this.metronomeTimer !== null) {
      clearTimeout(this.metronomeTimer);
      this.metronomeTimer = null;
    }
    this.syncMetronome();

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
      this.broadcastBinary(this.encodeLobbyStateFrameSync());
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
      const sql = this.ctx.storage.sql;
      sql.exec(
        `UPDATE room_meta
         SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
             match_status = ?, sandbox_continue = 0, pending_commands_blob = NULL
         WHERE id = 1`,
        nextBranchId,
        targetTick,
        nextPaused ? 1 : 0,
        nextPausedBySlot,
        activeStatus,
      );
      clearRoomDesyncSync(sql);
      sql.exec('DELETE FROM room_rewind_proposal');
      sql.exec('DELETE FROM tick_commands WHERE tick > ?', targetTick);
      truncateAndRebranchSnapshotsSync(sql, targetTick, nextBranchId);
      sql.exec('DELETE FROM safe_spots WHERE tick >= ?', targetTick);
      sql.exec(
        'UPDATE safe_spots SET branch_id = ? WHERE tick < ?',
        nextBranchId,
        targetTick,
      );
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
    this.rewindProposal = null;
    this.tickHeartbeats.clear();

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
    const sql = this.ctx.storage.sql;
    const maxPlayers = this.adapter.protocol.maxPlayers;
    const snapshot: RoomSnapshotRecord | null =
      options.ignoreSnapshots !== true && options.fromTick !== 0
        ? readLatestVerifiedSnapshotSync(sql, this.currentTick)
        : null;

    const startAfterTick =
      options.fromTick !== undefined
        ? Math.max(0, options.fromTick - 1)
        : snapshot !== null
          ? snapshot.tick
          : 0;

    const cmdRows = sql
      .exec<TickCommandSqlRow>(
        `SELECT tick, commands_blob
         FROM tick_commands
         WHERE tick > ? AND tick <= ?
         ORDER BY tick ASC`,
        startAfterTick,
        this.currentTick,
      )
      .toArray();

    const tickCommands: RoomTickCommandRow[] = cmdRows.map((row) => ({
      tick: row.tick >>> 0,
      commandsBlob: toUint8Array(row.commands_blob),
    }));

    const connectedMask = this.getConnectedPlayerMask();
    const activePlayers = Math.max(1, countMaskBits(connectedMask));
    let rewindProposal: RoomCatchupRewindProposal | null = null;
    if (
      this.rewindProposal !== null &&
      this.rewindProposal.branchId === this.branchId
    ) {
      rewindProposal = {
        proposerSlot: this.rewindProposal.proposerSlot,
        votesRequired: computeMajorityVotesRequired(activePlayers),
        votedMask: slotSetToMask(this.rewindProposal.votedSlots, maxPlayers),
        declinedMask: slotSetToMask(this.rewindProposal.declinedSlots, maxPlayers),
        ...(this.rewindProposal.pause !== undefined
          ? { pause: this.rewindProposal.pause }
          : {}),
        ...(this.rewindProposal.reason !== undefined
          ? { reason: this.rewindProposal.reason }
          : {}),
        branchId: this.rewindProposal.branchId,
        targetTick: this.rewindProposal.targetTick,
      };
    }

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
      safeSpots: this.readSafeSpotsSync(),
      rewindProposal,
      pendingCommands: !this.shouldRunMetronome()
        ? this.getCanonicalPendingCommandsSync()
        : [],
      players: this.readPlayerProfilesSync(connectedMask),
      spectatorCount: Math.min(255, this.getConnectedSpectatorCount()),
    };
  }

  private readSafeSpotsSync(): RoomSafeSpotRecord[] {
    const rows = this.ctx.storage.sql
      .exec<SafeSpotSqlRow>(
        `SELECT id, branch_id, tick, reason, created_at
         FROM safe_spots
         ORDER BY id DESC
         LIMIT ?`,
        NET_TUNING.maxSafeSpots,
      )
      .toArray();
    return rows.map((row) => ({
      id: row.id >>> 0,
      branchId: row.branch_id >>> 0,
      tick: row.tick >>> 0,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  private pruneSafeSpotsSync(): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM safe_spots
       WHERE id NOT IN (
         SELECT id FROM safe_spots
         ORDER BY id DESC
         LIMIT ?
       )`,
      NET_TUNING.maxSafeSpots,
    );
  }

  private pruneSpectatorsSync(): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM room_spectators
       WHERE rowid NOT IN (
         SELECT rowid FROM room_spectators
         ORDER BY rowid DESC
         LIMIT ?
       )`,
      MAX_RETAINED_SPECTATORS,
    );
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
