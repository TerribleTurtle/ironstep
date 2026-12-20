import { DurableObject } from 'cloudflare:workers';
import { SIM_TICK_MS } from '../src/engine/sim/types.ts';
import type { SubsystemHashes } from '../src/engine/sim/types.ts';
import {
  NET_TUNING,
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  WS_SUBPROTOCOL_V1,
  bytesToHex,
  coerceBinaryPayload,
  decodeClientWsFrame,
  decodeRewindReasonCode,
  encodeCatchupBundle,
  encodeRewindReasonCode,
  encodeServerDesyncAlertFrame,
  encodeServerErrorFrame,
  encodeServerHashCheckFrame,
  encodeServerPauseStateFrame,
  encodeServerPeerCursorFrame,
  encodeServerPeerRosterFrame,
  encodeServerPendingCommandsFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRoomResetFrame,
  encodeServerSafeSpotDismissedFrame,
  encodeServerSafeSpotFrame,
  encodeServerTickFrame,
  encodeServerWelcomeFrame,
  extractWsSessionToken,
  findFirstDivergingSubsystem,
  formatDefaultPlayerName,
  sanitizeDisplayName,
  toUint8Array,
} from '../src/game/net/protocol.ts';
import type {
  ClientHostResetPayload,
  DesyncSubsystemName,
  JoinRoomRequest,
  JoinRoomResponse,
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
} from '../src/game/net/protocol.ts';
import {
  MAX_COMMANDS_PER_TICK,
  decodeTickCommands,
  encodeReplayCommandStream,
  encodeTickCommands,
  readSwarmConfigLE,
  swarmConfigsEqual,
  writeSwarmConfigLE,
} from '../src/game/sim/codec.ts';
import {
  BUILDING_DEF_BY_ID,
  CMD_CLEAR_UNITS,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  CMD_SPAWN_SWARM,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
  MIN_PLAYER_COUNT,
  PRESET_STANDARD,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  SIM_VERSION,
  UNIT_KIND_COUNT,
  createCompetitiveConfig,
  getPresetConfig,
  isCommandAllowedInConfig,
  validateSwarmConfig,
} from '../src/game/sim/config.ts';
import type { MatchStatus, SwarmCommand, SwarmSimConfig } from '../src/game/sim/config.ts';
import { inspectSnapshotHeader } from '../src/game/sim/swarmSim.ts';

const UTF8_ENCODER = new TextEncoder();
const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/;
const WS_READY_STATE_OPEN = 1 as const;
const CURSOR_MIN_RELAY_INTERVAL_MS = 90 as const;
const MAX_RETAINED_SPECTATORS = 64 as const;

export const MAX_PENDING_COMMANDS_BLOB_BYTES =
  NET_TUNING.maxCommandPacketBytes - 16;

export function encodeBoundedPendingCommandsBlob(
  commands: readonly SwarmCommand[],
  config: SwarmSimConfig,
  maxBytes: number = MAX_PENDING_COMMANDS_BLOB_BYTES,
): Uint8Array {
  const blob = encodeTickCommands(commands, config);
  if (blob.byteLength > maxBytes) {
    throw new RangeError(
      `Pending tick commands (${blob.byteLength} B) exceed max byte budget (${maxBytes} B)`,
    );
  }
  return blob;
}

function assertValidIngressCommand(
  config: SwarmSimConfig,
  cmd: SwarmCommand,
): void {
  if (!isCommandAllowedInConfig(config, cmd)) {
    throw new RangeError(
      `Command kind ${cmd.kind} disallowed for slot ${cmd.playerId}`,
    );
  }
  switch (cmd.kind) {
    case CMD_PLACE_BUILDING: {
      if (
        cmd.tileX < 0 ||
        cmd.tileX >= config.width ||
        cmd.tileY < 0 ||
        cmd.tileY >= config.height
      ) {
        throw new RangeError(
          `Place command tile (${cmd.tileX}, ${cmd.tileY}) out of map bounds (${config.width}x${config.height})`,
        );
      }
      const buildingDef = BUILDING_DEF_BY_ID[cmd.arg0];
      if (buildingDef === undefined || !buildingDef.placeable) {
        throw new RangeError(`Invalid placeable buildingId: ${cmd.arg0}`);
      }
      if (cmd.arg1 !== 0) {
        throw new RangeError(`Unexpected place command arg1: ${cmd.arg1}`);
      }
      return;
    }
    case CMD_REMOVE_BUILDING: {
      if (
        cmd.tileX < 0 ||
        cmd.tileX >= config.width ||
        cmd.tileY < 0 ||
        cmd.tileY >= config.height
      ) {
        throw new RangeError(
          `Remove command tile (${cmd.tileX}, ${cmd.tileY}) out of map bounds (${config.width}x${config.height})`,
        );
      }
      if (cmd.arg0 !== 0 || cmd.arg1 !== 0) {
        throw new RangeError(
          `Unexpected remove command args (${cmd.arg0}, ${cmd.arg1})`,
        );
      }
      return;
    }
    case CMD_SPAWN_SWARM: {
      const inBounds =
        cmd.tileX >= 0 &&
        cmd.tileX < config.width &&
        cmd.tileY >= 0 &&
        cmd.tileY < config.height;
      const perimeterSpawn = cmd.tileX === -1 && cmd.tileY === -1;
      if (!inBounds && !perimeterSpawn) {
        throw new RangeError(
          `Spawn command tile (${cmd.tileX}, ${cmd.tileY}) out of map bounds`,
        );
      }
      if (cmd.arg0 < 1 || cmd.arg0 > config.maxUnits) {
        throw new RangeError(`Invalid spawn count: ${cmd.arg0}`);
      }
      if (cmd.arg1 < 0 || cmd.arg1 >= UNIT_KIND_COUNT) {
        throw new RangeError(`Invalid spawn unitKind: ${cmd.arg1}`);
      }
      return;
    }
    case CMD_CLEAR_UNITS: {
      if (
        cmd.tileX !== -1 ||
        cmd.tileY !== -1 ||
        cmd.arg0 !== 0 ||
        cmd.arg1 !== 0
      ) {
        throw new RangeError('Unexpected clearUnits command arguments');
      }
      return;
    }
    default:
      throw new RangeError(`Unknown command kind: ${cmd.kind}`);
  }
}

export interface SocketAttachment {
  readonly slot: number;
  readonly playerUid: string;
  readonly role: RoomRole;
}

export interface CatchupQueryOptions {
  readonly ignoreSnapshots?: boolean;
  readonly fromTick?: number;
}

export interface RoomInspectionSummary {
  readonly initialized: boolean;
  readonly simVersion: string;
  readonly seed: number;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly matchStatus: MatchStatus;
  readonly activeTimer: boolean;
  readonly connectedSockets: number;
  readonly connectedPlayerMask: number;
  readonly uploaderSlot: number;
  readonly tickCommandRowCount: number;
  readonly snapshotTicks: readonly number[];
  readonly safeSpots: readonly RoomSafeSpotRecord[];
  readonly desync: RoomDesyncRecord | null;
}

export interface UploadSnapshotRpcResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

export interface RewindRpcResult {
  readonly committed: boolean;
  readonly branchId: number;
  readonly targetTick: number;
  readonly votesRequired: number;
  readonly votedCount: number;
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

interface PeerHeartbeatReport {
  readonly hashes: SubsystemHashes;
  readonly matchStatus: MatchStatus;
}

type TableInfoSqlRow = {
  name: string;
};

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

type SnapshotSqlRow = {
  tick: number;
  branch_id: number;
  root_hash: number;
  state_blob: ArrayBuffer;
};

type SnapshotVerificationRow = {
  uploader_slot: number;
  voter_mask: number;
  verified: number;
  root_hash: number;
};

type DesyncSqlRow = {
  branch_id: number;
  tick: number;
  slot_a: number;
  slot_b: number;
  subsystem: string;
  units_a: number;
  buildings_a: number;
  economy_a: number;
  rng_a: number;
  flow_a: number;
  root_a: number;
  units_b: number;
  buildings_b: number;
  economy_b: number;
  rng_b: number;
  flow_b: number;
  root_b: number;
};

type SnapshotTickRow = {
  tick: number;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSocketAttachment(raw: unknown): SocketAttachment | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const slot = raw['slot'];
  const playerUid = raw['playerUid'];
  const role = raw['role'];
  if (
    typeof slot !== 'number' ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot > MAX_PLAYER_COUNT ||
    typeof playerUid !== 'string' ||
    playerUid.length === 0 ||
    (role !== 'host' && role !== 'guest' && role !== 'spectator')
  ) {
    return null;
  }
  return { slot, playerUid, role };
}

function decodeStoredRole(raw: string): RoomRole {
  if (raw === 'host') return 'host';
  if (raw === 'guest') return 'guest';
  return 'spectator';
}

function decodeStoredMatchStatus(raw: number): MatchStatus {
  if (raw === MATCH_STATUS_VICTORY) return MATCH_STATUS_VICTORY;
  if (raw === MATCH_STATUS_DEFEAT) return MATCH_STATUS_DEFEAT;
  return MATCH_STATUS_ACTIVE;
}

function decodeStoredSubsystem(raw: string): DesyncSubsystemName {
  if (
    raw === 'units' ||
    raw === 'buildings' ||
    raw === 'economy' ||
    raw === 'rng' ||
    raw === 'flow' ||
    raw === 'root'
  ) {
    return raw;
  }
  return 'root';
}

function countMaskBits(mask: number): number {
  let m = mask >>> 0;
  let c = 0;
  while (m !== 0) {
    c += m & 1;
    m >>>= 1;
  }
  return c;
}

function slotSetToMask(slots: ReadonlySet<number>): number {
  let mask = 0;
  for (const s of slots) {
    if (s >= 1 && s <= MAX_PLAYER_COUNT) {
      mask |= 1 << (s - 1);
    }
  }
  return mask;
}

function maskToSlotSet(mask: number): Set<number> {
  const out = new Set<number>();
  for (let slot = 1; slot <= MAX_PLAYER_COUNT; slot++) {
    if ((mask & (1 << (slot - 1))) !== 0) {
      out.add(slot);
    }
  }
  return out;
}

function encodeStoredPauseCode(pause: boolean | undefined): number {
  if (pause === undefined) return 2;
  return pause ? 1 : 0;
}

function decodeStoredPauseCode(code: number): boolean | undefined {
  if (code === 1) return true;
  if (code === 0) return false;
  return undefined;
}

function generateSessionTokenHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function generateSeedU32(): number {
  const words = new Uint32Array(1);
  crypto.getRandomValues(words);
  const candidate = (words[0] ?? 1337) >>> 0;
  return candidate !== 0 ? candidate : 1337;
}

async function sha256TokenBytes(sessionToken: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    UTF8_ENCODER.encode(sessionToken.toLowerCase()),
  );
  return new Uint8Array(digest);
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  return crypto.subtle.timingSafeEqual(a, b);
}

function extractBearerToken(authHeader: string | null): string | null {
  if (authHeader === null) return null;
  const trimmed = authHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = trimmed.slice(7).trim().toLowerCase();
  return HEX_TOKEN_RE.test(token) ? token : null;
}

function isSendableCloseCode(code: number): boolean {
  return (
    code >= 1000 &&
    code < 5000 &&
    code !== 1004 &&
    code !== 1005 &&
    code !== 1006 &&
    code !== 1015
  );
}

/**
 * Stateful SQLite-backed Cloudflare Durable Object implementing Pylon Fall's
 * deterministic Command-Relay with Hybrid Active Metronome + Clean Hibernation:
 * - Zero 20Hz `setAlarm()` loops (uses an in-memory 50 ms drift-corrected timer only
 *   while active & unpaused, clearing immediately on pause, empty room, desync, or match end).
 * - Synchronous `transactionSync` truncate-on-rewind (`DELETE WHERE tick > K`, `0` copied rows).
 * - 0-sim `inspectSnapshotHeader` validation on uploaded Snapshot v6 blobs.
 * - Automatic disconnect Safe-Spot bookmarks in `webSocketClose`.
 */
export class RoomDO extends DurableObject<Env> {
  private initialized = false;
  private roomIdLabel = 'room';
  private simVersion: string = SIM_VERSION;
  private seed = 1337;
  private roomConfig: SwarmSimConfig = createCompetitiveConfig(
    getPresetConfig(PRESET_STANDARD),
    2,
  );
  private branchId = 0;
  private currentTick = 0;
  private paused = false;
  private pausedBySlot = 0;
  private matchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private sandboxContinueEnabled = false;

  private pendingCommands: SwarmCommand[] = [];
  private nextPendingSeq = 0;

  private metronomeTimer: ReturnType<typeof setTimeout> | null = null;
  private nextTickDeadlineMs = 0;

  private readonly socketAttachments = new Map<WebSocket, SocketAttachment>();
  private readonly supersededSockets = new WeakSet<WebSocket>();
  private readonly tickHeartbeats = new Map<number, Map<number, PeerHeartbeatReport>>();
  private readonly lastCursorRelayAtMs = new Map<number, number>();
  private readonly activeCursorSlots = new Set<number>();
  private rewindProposal: ActiveRewindProposal | null = null;
  private activeDesync: RoomDesyncRecord | null = null;

  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(WS_KEEPALIVE_PING, WS_KEEPALIVE_PONG),
    );
    ctx.blockConcurrencyWhile(async () => {
      this.initializeSchemaAndRehydrateSync();
    });
  }

  private initializeSchemaAndRehydrateSync(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        sim_version TEXT NOT NULL,
        seed INTEGER NOT NULL,
        config_blob BLOB NOT NULL,
        branch_id INTEGER NOT NULL,
        current_tick INTEGER NOT NULL,
        paused INTEGER NOT NULL,
        paused_by_slot INTEGER NOT NULL DEFAULT 0,
        match_status INTEGER NOT NULL DEFAULT 0,
        sandbox_continue INTEGER NOT NULL DEFAULT 0,
        pending_commands_blob BLOB DEFAULT NULL
      );
      CREATE TABLE IF NOT EXISTS room_players (
        slot INTEGER PRIMARY KEY CHECK(slot BETWEEN 1 AND 8),
        player_uid TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        token_sha256 BLOB NOT NULL,
        display_name TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS room_spectators (
        player_uid TEXT PRIMARY KEY,
        token_sha256 BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_room_spectators_token
        ON room_spectators(token_sha256);
      CREATE TABLE IF NOT EXISTS tick_commands (
        tick INTEGER PRIMARY KEY,
        commands_blob BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        tick INTEGER PRIMARY KEY,
        branch_id INTEGER NOT NULL,
        uploader_slot INTEGER NOT NULL DEFAULT 1,
        voter_mask INTEGER NOT NULL DEFAULT 1,
        verified INTEGER NOT NULL DEFAULT 0,
        root_hash INTEGER NOT NULL,
        state_blob BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS safe_spots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_id INTEGER NOT NULL,
        tick INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_desync (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        branch_id INTEGER NOT NULL,
        tick INTEGER NOT NULL,
        slot_a INTEGER NOT NULL,
        slot_b INTEGER NOT NULL,
        subsystem TEXT NOT NULL,
        units_a INTEGER NOT NULL,
        buildings_a INTEGER NOT NULL,
        economy_a INTEGER NOT NULL,
        rng_a INTEGER NOT NULL,
        flow_a INTEGER NOT NULL,
        root_a INTEGER NOT NULL,
        units_b INTEGER NOT NULL,
        buildings_b INTEGER NOT NULL,
        economy_b INTEGER NOT NULL,
        rng_b INTEGER NOT NULL,
        flow_b INTEGER NOT NULL,
        root_b INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_rewind_proposal (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        branch_id INTEGER NOT NULL,
        target_tick INTEGER NOT NULL,
        proposer_slot INTEGER NOT NULL,
        pause_code INTEGER NOT NULL,
        reason_code INTEGER NOT NULL DEFAULT 0,
        voted_mask INTEGER NOT NULL,
        declined_mask INTEGER NOT NULL DEFAULT 0
      );
    `);

    const metaCols = new Set(
      sql
        .exec<TableInfoSqlRow>('PRAGMA table_info(room_meta)')
        .toArray()
        .map((r) => r.name),
    );
    if (!metaCols.has('paused_by_slot')) {
      sql.exec(
        'ALTER TABLE room_meta ADD COLUMN paused_by_slot INTEGER NOT NULL DEFAULT 0',
      );
    }

    const playerCols = new Set(
      sql
        .exec<TableInfoSqlRow>('PRAGMA table_info(room_players)')
        .toArray()
        .map((r) => r.name),
    );
    if (!playerCols.has('display_name')) {
      sql.exec(
        "ALTER TABLE room_players ADD COLUMN display_name TEXT NOT NULL DEFAULT ''",
      );
    }

    const metaRows = sql
      .exec<RoomMetaRow>(
        `SELECT sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
                match_status, sandbox_continue, pending_commands_blob
         FROM room_meta WHERE id = 1`,
      )
      .toArray();
    const meta = metaRows[0];
    if (meta !== undefined) {
      const config = readSwarmConfigLE(toUint8Array(meta.config_blob));
      const branchId = meta.branch_id >>> 0;
      const maxCmdRow = sql
        .exec<MaxTickRow>('SELECT MAX(tick) AS max_tick FROM tick_commands')
        .toArray()[0];
      const maxSnapRow = sql
        .exec<MaxTickRow>(
          'SELECT MAX(tick) AS max_tick FROM snapshots WHERE branch_id = ? AND verified = 1',
          branchId,
        )
        .toArray()[0];
      const maxPersistedTick = Math.max(
        meta.current_tick >>> 0,
        (maxCmdRow?.max_tick ?? 0) >>> 0,
        (maxSnapRow?.max_tick ?? 0) >>> 0,
      ) >>> 0;

      this.initialized = true;
      this.simVersion = meta.sim_version;
      this.seed = meta.seed >>> 0;
      this.roomConfig = config;
      this.branchId = branchId;
      this.currentTick = maxPersistedTick;
      this.paused = meta.paused !== 0;
      const rawPausedBy = meta.paused_by_slot >>> 0;
      this.pausedBySlot =
        this.paused && rawPausedBy >= 1 && rawPausedBy <= MAX_PLAYER_COUNT
          ? rawPausedBy
          : 0;
      this.matchStatus = decodeStoredMatchStatus(meta.match_status);
      this.sandboxContinueEnabled = meta.sandbox_continue !== 0;

      if (meta.pending_commands_blob !== null) {
        const restored = decodeTickCommands(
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

      const desyncRow = sql
        .exec<DesyncSqlRow>(
          `SELECT branch_id, tick, slot_a, slot_b, subsystem,
                  units_a, buildings_a, economy_a, rng_a, flow_a, root_a,
                  units_b, buildings_b, economy_b, rng_b, flow_b, root_b
           FROM room_desync WHERE id = 1`,
        )
        .toArray()[0];
      if (desyncRow !== undefined && (desyncRow.branch_id >>> 0) === branchId) {
        this.activeDesync = {
          branchId: desyncRow.branch_id >>> 0,
          tick: desyncRow.tick >>> 0,
          slotA: desyncRow.slot_a,
          slotB: desyncRow.slot_b,
          subsystem: decodeStoredSubsystem(desyncRow.subsystem),
          hashesA: {
            units: desyncRow.units_a >>> 0,
            buildings: desyncRow.buildings_a >>> 0,
            economy: desyncRow.economy_a >>> 0,
            rng: desyncRow.rng_a >>> 0,
            flow: desyncRow.flow_a >>> 0,
            root: desyncRow.root_a >>> 0,
          },
          hashesB: {
            units: desyncRow.units_b >>> 0,
            buildings: desyncRow.buildings_b >>> 0,
            economy: desyncRow.economy_b >>> 0,
            rng: desyncRow.rng_b >>> 0,
            flow: desyncRow.flow_b >>> 0,
            root: desyncRow.root_b >>> 0,
          },
        };
      } else {
        this.activeDesync = null;
      }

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
        rewindRow.proposer_slot <= MAX_PLAYER_COUNT
      ) {
        let parsedReason: RewindProposalReason | undefined;
        try {
          parsedReason = decodeRewindReasonCode(rewindRow.reason_code);
        } catch {
          parsedReason = undefined;
        }
        const votedSlots = maskToSlotSet(rewindRow.voted_mask);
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
            declinedSlots: maskToSlotSet(rewindRow.declined_mask),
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

    this.socketAttachments.clear();
    const sockets = this.ctx.getWebSockets();
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws === undefined) continue;
      const parsed = parseSocketAttachment(ws.deserializeAttachment());
      if (parsed !== null) {
        this.socketAttachments.set(ws, parsed);
      }
    }
  }

  public async createOrJoinRoom(
    roomId: string,
    request: JoinRoomRequest = {},
  ): Promise<JoinRoomResponse> {
    this.roomIdLabel = roomId;

    // 1. Check reconnect via existing Web Crypto sessionToken first (only when requested role matches)
    if (request.sessionToken !== undefined && request.sessionToken.length > 0) {
      const existing = await this.authenticateSessionToken(request.sessionToken);
      const wantsSpectator = request.spectator === true;
      if (
        existing !== null &&
        this.initialized &&
        (existing.role === 'spectator') === wantsSpectator
      ) {
        if (
          existing.slot >= 1 &&
          existing.role !== 'spectator' &&
          request.displayName !== undefined
        ) {
          const cleanName = sanitizeDisplayName(request.displayName);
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
          request.sessionToken.toLowerCase(),
          existing.role,
        );
      }
    }

    // 2. Initialize room_meta on first creator join (spectators cannot initialize a nonexistent room)
    if (!this.initialized) {
      if (request.spectator === true) {
        throw new Error(
          `Room "${roomId}" has not been initialized yet; a player must create it first`,
        );
      }
      const presetId = request.presetId ?? PRESET_STANDARD;
      const basePreset = getPresetConfig(presetId);
      let baseWithLayout: SwarmSimConfig = basePreset;
      if (request.mapLayoutId !== undefined) {
        if (
          request.mapLayoutId !== MAP_LAYOUT_CANYON &&
          request.mapLayoutId !== MAP_LAYOUT_OPEN
        ) {
          throw new RangeError(`Invalid mapLayoutId: ${request.mapLayoutId}`);
        }
        if (request.mapLayoutId !== basePreset.mapLayoutId) {
          baseWithLayout = Object.freeze({
            ...basePreset,
            mapLayoutId: request.mapLayoutId,
          });
        }
      }
      const requestedPlayers = request.playerCount ?? 2;
      const clampedPlayers = Math.max(
        MIN_PLAYER_COUNT,
        Math.min(MAX_PLAYER_COUNT, requestedPlayers),
      );
      let config = createCompetitiveConfig(baseWithLayout, clampedPlayers);
      if (request.allowDebugCommands === true) {
        config = Object.freeze({
          ...config,
          rulesFlags: RULE_FLAG_ALLOW_DEBUG_COMMANDS,
        });
        validateSwarmConfig(config);
      }
      const seed = request.seed !== undefined ? request.seed >>> 0 : generateSeedU32();
      const configBlob = writeSwarmConfigLE(config);

      this.ctx.storage.sql.exec(
        `INSERT INTO room_meta (
           id, sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot, match_status
         ) VALUES (1, ?, ?, ?, 0, 0, 0, 0, 0)`,
        SIM_VERSION,
        seed,
        configBlob,
      );

      this.initialized = true;
      this.simVersion = SIM_VERSION;
      this.seed = seed;
      this.roomConfig = config;
      this.branchId = 0;
      this.currentTick = 0;
      this.paused = false;
      this.pausedBySlot = 0;
      this.matchStatus = MATCH_STATUS_ACTIVE;
      this.sandboxContinueEnabled = false;
    }

    // 3. Explicit spectator join or allocate next open player slot `1..playerCount`
    const sessionToken = generateSessionTokenHex();
    const tokenHash = await sha256TokenBytes(sessionToken);
    const playerUid = crypto.randomUUID();

    if (request.spectator === true) {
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

    const takenRows = this.ctx.storage.sql
      .exec<{ slot: number }>('SELECT slot FROM room_players ORDER BY slot ASC')
      .toArray();
    const takenSlots = new Set<number>();
    for (let i = 0; i < takenRows.length; i++) {
      const s = takenRows[i]?.slot;
      if (s !== undefined) takenSlots.add(s);
    }

    let assignedSlot = 0;
    for (let candidate = 1; candidate <= this.roomConfig.playerCount; candidate++) {
      if (!takenSlots.has(candidate)) {
        assignedSlot = candidate;
        break;
      }
    }

    if (assignedSlot === 0) {
      throw new Error(
        `Room "${roomId}" is full (${this.roomConfig.playerCount}/${this.roomConfig.playerCount} player slots claimed)`,
      );
    }

    const role: RoomRole = assignedSlot === 1 ? 'host' : 'guest';
    const displayName =
      (request.displayName !== undefined
        ? sanitizeDisplayName(request.displayName)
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
    this.assertInitialized();
    const bundle = this.readCatchupBundleSync(options);
    return encodeCatchupBundle(bundle);
  }

  public async getRoomInspection(): Promise<RoomInspectionSummary> {
    const sql = this.ctx.storage.sql;
    const cmdCountRow = sql
      .exec<CountRow>('SELECT COUNT(*) AS cnt FROM tick_commands')
      .toArray()[0];
    const snapRows = sql
      .exec<SnapshotTickRow>(
        'SELECT tick FROM snapshots WHERE verified = 1 ORDER BY tick ASC',
      )
      .toArray();
    const safeSpots = this.readSafeSpotsSync();

    return {
      initialized: this.initialized,
      simVersion: this.simVersion,
      seed: this.seed,
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      matchStatus: this.matchStatus,
      activeTimer: this.metronomeTimer !== null,
      connectedSockets: this.getOpenSockets().length,
      connectedPlayerMask: this.getConnectedPlayerMask(),
      uploaderSlot: this.getDesignatedUploaderSlot(),
      tickCommandRowCount: cmdCountRow?.cnt ?? 0,
      snapshotTicks: snapRows.map((r) => r.tick >>> 0),
      safeSpots,
      desync: this.activeDesync,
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
    if (auth === null || auth.slot < 1 || auth.role === 'spectator') {
      return { accepted: false, reason: 'Unauthorized snapshot uploader' };
    }
    return this.acceptPeerSnapshotSync(auth.slot, branchId, tick, rootHash, stateBlob);
  }

  public async rewindToTick(
    sessionToken: string,
    branchId: number,
    targetTick: number,
    pause?: boolean,
  ): Promise<RewindRpcResult> {
    this.assertInitialized();
    const auth = await this.authenticateSessionToken(sessionToken);
    if (auth === null || auth.slot < 1 || auth.role === 'spectator') {
      throw new Error('Unauthorized rewind voter');
    }
    return this.processRewindVoteSync(auth.slot, branchId, targetTick, pause);
  }

  public async exportBugBundle(roomId = this.roomIdLabel): Promise<RoomBugBundle> {
    this.assertInitialized();
    const rows = this.ctx.storage.sql
      .exec<TickCommandSqlRow>(
        'SELECT tick, commands_blob FROM tick_commands WHERE tick <= ? ORDER BY tick ASC',
        this.currentTick,
      )
      .toArray();

    const allCommands: SwarmCommand[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) continue;
      const decoded = decodeTickCommands(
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

    const replayStream = encodeReplayCommandStream(allCommands, this.roomConfig);
    return {
      roomId,
      simVersion: this.simVersion,
      seed: this.seed,
      configHex: bytesToHex(writeSwarmConfigLE(this.roomConfig)),
      branchId: this.branchId,
      currentTick: this.currentTick,
      replayStreamHex: bytesToHex(replayStream),
      desync: this.activeDesync,
      safeSpots: this.readSafeSpotsSync(),
    };
  }

  /**
   * Test/control helper to deterministically close `count` authoritative ticks
   * without waiting for wall-clock 50 ms intervals when driving deterministic tests.
   */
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

    // Close any stale socket belonging to the same playerUid before accepting replacement
    const existingSockets = this.getOpenSockets();
    for (let i = 0; i < existingSockets.length; i++) {
      const prevWs = existingSockets[i];
      if (prevWs === undefined) continue;
      const prevAtt = this.readSocketAttachment(prevWs);
      if (prevAtt !== null && prevAtt.playerUid === identity.playerUid) {
        this.supersededSockets.add(prevWs);
        this.clearSocketAttachment(prevWs);
        try {
          prevWs.close(1000, 'Superseded by reconnect');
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

    this.sendBinarySafe(
      server,
      encodeServerWelcomeFrame({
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
      encodeServerPeerRosterFrame({
        connectedMask,
        uploaderSlot,
        playerCount: this.roomConfig.playerCount,
        branchId: this.branchId,
        currentTick: this.currentTick,
      }),
    );

    this.broadcastBinary(this.encodePlayerDirectoryFrameSync(connectedMask));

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
        encodeServerDesyncAlertFrame({
          slotA: this.activeDesync.slotA,
          slotB: this.activeDesync.slotB,
          subsystem: this.activeDesync.subsystem,
          branchId: this.activeDesync.branchId,
          tick: this.activeDesync.tick,
          hashA: this.activeDesync.hashesA[this.activeDesync.subsystem],
          hashB: this.activeDesync.hashesB[this.activeDesync.subsystem],
        }),
      );
    }

    this.syncMetronome();

    const responseHeaders = new Headers();
    if (protoHeader !== null && protoHeader.includes(WS_SUBPROTOCOL_V1)) {
      responseHeaders.set('Sec-WebSocket-Protocol', WS_SUBPROTOCOL_V1);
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
    if (typeof message === 'string') {
      if (message === WS_KEEPALIVE_PING) {
        try {
          ws.send(WS_KEEPALIVE_PONG);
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
        encodeServerErrorFrame(WS_ERR_UNAUTHORIZED, 'Missing WebSocket attachment'),
      );
      return;
    }

    const bytes = coerceBinaryPayload(message) ?? new Uint8Array(message);
    const frameTag = bytes[0] ?? 0;

    let decoded;
    try {
      decoded = decodeClientWsFrame(bytes, this.roomConfig);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        frameTag === 0x01 && msg.includes('disallowed')
          ? WS_ERR_DISALLOWED_CMD
          : WS_ERR_BAD_FRAME;
      this.sendBinarySafe(ws, encodeServerErrorFrame(code, msg));
      return;
    }

    switch (decoded.type) {
      case 'commands': {
        if (
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Spectators cannot enqueue simulation commands',
            ),
          );
          return;
        }
        // Silently drop packets belonging to a superseded branchId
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
          this.sendBinarySafe(ws, encodeServerErrorFrame(code, msg));
          return;
        }
        this.syncMetronome();
        return;
      }

      case 'heartbeat': {
        if (
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Spectators cannot report simulation heartbeats',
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
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(WS_ERR_UNAUTHORIZED, 'Spectators cannot upload snapshots'),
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
            encodeServerErrorFrame(WS_ERR_INVALID_SNAPSHOT, res.reason),
          );
        }
        return;
      }

      case 'pause': {
        if (
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(WS_ERR_UNAUTHORIZED, 'Spectators cannot toggle pause'),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        if (!decoded.paused && this.activeDesync !== null) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Room is halted due to desync; rewind to recover',
            ),
          );
          return;
        }
        if (
          !decoded.paused &&
          this.matchStatus !== MATCH_STATUS_ACTIVE &&
          !this.sandboxContinueEnabled
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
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
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(WS_ERR_UNAUTHORIZED, 'Spectators cannot vote to rewind'),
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
          this.sendBinarySafe(ws, encodeServerErrorFrame(WS_ERR_INVALID_REWIND, msg));
        }
        return;
      }

      case 'continueSandbox': {
        if (
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Spectators cannot continue sandbox',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        if (this.activeDesync !== null) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Room is halted due to desync; rewind to recover',
            ),
          );
          return;
        }
        if (this.matchStatus === MATCH_STATUS_ACTIVE) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_BAD_FRAME,
              'Cannot continue sandbox while match is still active',
            ),
          );
          return;
        }
        this.sandboxContinueEnabled = true;
        this.setPausedStateSync(false, attachment.slot);
        return;
      }

      case 'rewindCancel': {
        if (
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Spectators cannot cancel or decline rewinds',
            ),
          );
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
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Spectators cannot dismiss Safe-Spots',
            ),
          );
          return;
        }
        if (decoded.branchId !== this.branchId) {
          return;
        }
        this.dismissSafeSpotSync(decoded.safeSpotId);
        return;
      }

      case 'hostReset': {
        if (attachment.slot !== 1 || attachment.role !== 'host') {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Only the room host can reset the match',
            ),
          );
          return;
        }
        try {
          this.handleHostResetSync(attachment.slot, decoded);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.sendBinarySafe(ws, encodeServerErrorFrame(WS_ERR_BAD_FRAME, msg));
        }
        return;
      }

      case 'cursor': {
        if (
          attachment.slot < 1 ||
          attachment.slot > this.roomConfig.playerCount ||
          attachment.role === 'spectator'
        ) {
          this.sendBinarySafe(
            ws,
            encodeServerErrorFrame(
              WS_ERR_UNAUTHORIZED,
              'Spectators cannot broadcast cursors',
            ),
          );
          return;
        }
        this.relayPeerCursorEphemeral(ws, attachment.slot, decoded);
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

    if (!wasSuperseded && attachment !== null && attachment.slot >= 1) {
      this.lastCursorRelayAtMs.delete(attachment.slot);
      this.activeCursorSlots.delete(attachment.slot);
      this.broadcastBinary(
        encodeServerPeerCursorFrame({
          slot: attachment.slot,
          tool: 'inspect',
          buildingId: 0,
          tileX: -1,
          tileY: -1,
        }),
        ws,
      );

      // 1. Resolve any in-flight rewind proposal FIRST so an auto-commit never wipes
      //    the freshly-created disconnect Safe-Spot or broadcasts out-of-order frames.
      if (this.rewindProposal !== null) {
        const prop = this.rewindProposal;
        prop.votedSlots.delete(attachment.slot);
        prop.declinedSlots.delete(attachment.slot);
        const remainingPlayers = this.getConnectedPlayerCount(ws);
        const remainingMask = this.getConnectedPlayerMask(ws);
        const votesRequired =
          remainingPlayers > 0 ? Math.floor(remainingPlayers / 2) + 1 : 1;
        const declinedRemaining = countMaskBits(
          remainingMask & slotSetToMask(prop.declinedSlots),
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
              encodeServerRewindProposalFrame({
                proposerSlot: prop.proposerSlot,
                votesRequired,
                votedMask: slotSetToMask(prop.votedSlots),
                ...(prop.declinedSlots.size > 0
                  ? { declinedMask: slotSetToMask(prop.declinedSlots) }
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

      // 2. Pin disconnect Safe-Spot on the surviving `(this.branchId, this.currentTick)`.
      const inserted = this.ctx.storage.sql
        .exec<InsertedIdRow>(
          `INSERT INTO safe_spots (branch_id, tick, reason, created_at)
           VALUES (?, ?, ?, ?)
           RETURNING id`,
          this.branchId,
          this.currentTick,
          `disconnect:slot-${attachment.slot}`,
          Date.now(),
        )
        .one();

      this.pruneSafeSpotsSync();

      this.broadcastBinary(
        encodeServerSafeSpotFrame({
          disconnectedSlot: attachment.slot,
          safeSpotId: inserted.id >>> 0,
          branchId: this.branchId,
          tick: this.currentTick,
        }),
        ws,
      );
    }

    const connectedMask = this.getConnectedPlayerMask(ws);
    if (countMaskBits(connectedMask) === 1) {
      this.ctx.storage.sql.exec(
        'UPDATE snapshots SET verified = 1 WHERE verified = 0 AND (voter_mask & ?) != 0',
        connectedMask,
      );
    }
    const uploaderSlot = this.getDesignatedUploaderSlot(ws);
    this.broadcastBinary(
      encodeServerPeerRosterFrame({
        connectedMask,
        uploaderSlot,
        playerCount: this.roomConfig.playerCount,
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
      throw new Error('RoomDO has not been initialized');
    }
  }

  private buildJoinResponse(
    roomId: string,
    slot: number,
    playerUid: string,
    sessionToken: string,
    role: RoomRole,
  ): JoinRoomResponse {
    return {
      roomId,
      slot,
      playerUid,
      sessionToken,
      role,
      simVersion: this.simVersion,
      seed: this.seed,
      configHex: bytesToHex(writeSwarmConfigLE(this.roomConfig)),
      branchId: this.branchId,
      currentTick: this.currentTick,
      paused: this.paused,
      matchStatus: this.matchStatus,
    };
  }

  private async authenticateSessionToken(
    sessionToken: string,
  ): Promise<SocketAttachment | null> {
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
    const parsed = parseSocketAttachment(ws.deserializeAttachment());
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
    const sockets = this.getOpenSockets(excludeWs);
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws === undefined) continue;
      const att = this.readSocketAttachment(ws);
      if (att !== null && att.slot >= 1 && att.slot <= MAX_PLAYER_COUNT) {
        mask |= 1 << (att.slot - 1);
      }
    }
    return mask;
  }

  private getConnectedPlayerCount(excludeWs?: WebSocket): number {
    let mask = this.getConnectedPlayerMask(excludeWs);
    let count = 0;
    while (mask !== 0) {
      count += mask & 1;
      mask >>>= 1;
    }
    return count;
  }

  private getDesignatedUploaderSlot(excludeWs?: WebSocket): number {
    const mask = this.getConnectedPlayerMask(excludeWs);
    for (let slot = 1; slot <= MAX_PLAYER_COUNT; slot++) {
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
    const rows = this.ctx.storage.sql
      .exec<RoomPlayerProfileSqlRow>(
        'SELECT slot, role, display_name FROM room_players ORDER BY slot ASC',
      )
      .toArray();
    const out: RoomPlayerProfile[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) continue;
      if (row.slot < 1 || row.slot > this.roomConfig.playerCount) continue;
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
    return encodeServerPlayerDirectoryFrame({
      branchId: this.branchId,
      playerCount: this.roomConfig.playerCount,
      spectatorCount: Math.min(255, this.getConnectedSpectatorCount(excludeWs)),
      players: this.readPlayerProfilesSync(connectedMask),
    });
  }

  private getCanonicalPendingCommandsSync(): SwarmCommand[] {
    const targetTick = (this.currentTick + 1) >>> 0;
    return this.pendingCommands.map((cmd, idx) => ({
      ...cmd,
      tick: targetTick,
      seq: idx >>> 0,
    }));
  }

  private encodePendingCommandsFrameSync(): Uint8Array {
    const targetTick = (this.currentTick + 1) >>> 0;
    return encodeServerPendingCommandsFrame(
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
    commands: readonly SwarmCommand[],
  ): void {
    if (commands.length === 0) {
      return;
    }
    const targetTick = (this.currentTick + 1) >>> 0;
    const isPausedQueue = !this.shouldRunMetronome();
    const candidatePending = this.pendingCommands.slice();
    let candidateSeq = this.nextPendingSeq;
    let changed = false;

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      const seq = candidateSeq;
      candidateSeq = (candidateSeq + 1) >>> 0;
      const stamped: SwarmCommand = {
        tick: targetTick,
        seq,
        playerId: playerSlot,
        kind: cmd.kind,
        tileX: cmd.tileX | 0,
        tileY: cmd.tileY | 0,
        arg0: cmd.arg0 | 0,
        arg1: cmd.arg1 | 0,
      };
      assertValidIngressCommand(this.roomConfig, stamped);

      if (isPausedQueue && stamped.kind === CMD_REMOVE_BUILDING) {
        const placeIdx = candidatePending.findIndex(
          (p) =>
            p.kind === CMD_PLACE_BUILDING &&
            p.tileX === stamped.tileX &&
            p.tileY === stamped.tileY,
        );
        if (placeIdx !== -1) {
          // Same-tile cancel-on-undo while paused: remove the queued build with 0% credit burn!
          candidatePending.splice(placeIdx, 1);
          changed = true;
          continue;
        }
        const dupRemoveIdx = candidatePending.findIndex(
          (p) =>
            p.kind === CMD_REMOVE_BUILDING &&
            p.tileX === stamped.tileX &&
            p.tileY === stamped.tileY,
        );
        if (dupRemoveIdx !== -1) {
          continue;
        }
      } else if (isPausedQueue && stamped.kind === CMD_PLACE_BUILDING) {
        const existingPlaceIdx = candidatePending.findIndex(
          (p) =>
            p.kind === CMD_PLACE_BUILDING &&
            p.tileX === stamped.tileX &&
            p.tileY === stamped.tileY,
        );
        if (existingPlaceIdx !== -1) {
          const existing = candidatePending[existingPlaceIdx];
          if (existing !== undefined && existing.arg0 === stamped.arg0) {
            continue;
          }
          candidatePending.splice(existingPlaceIdx, 1);
          candidatePending.push(stamped);
          changed = true;
          continue;
        }
      }

      if (candidatePending.length >= MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      candidatePending.push(stamped);
      changed = true;
    }

    if (!changed) {
      return;
    }

    const canonicalNext = candidatePending.map((cmd, idx) => ({
      ...cmd,
      tick: targetTick,
      seq: idx >>> 0,
    }));
    const pendingBlob =
      canonicalNext.length === 0
        ? null
        : encodeBoundedPendingCommandsBlob(canonicalNext, this.roomConfig);

    if (isPausedQueue) {
      const pendingFrame = encodeServerPendingCommandsFrame(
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

    const commandsForTick: SwarmCommand[] =
      queued.length === 0
        ? []
        : queued.map((cmd, idx) => ({
            ...cmd,
            tick: closedTick,
            seq: idx >>> 0,
          }));

    const { frame, commandsBlob } = encodeServerTickFrame(
      this.branchId,
      closedTick,
      commandsForTick,
      this.roomConfig,
    );

    // Persist first atomically in transactionSync, mutate in-memory state second
    const shouldPersistMetaTick =
      closedTick % NET_TUNING.metaPersistIntervalTicks === 0;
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
    if (!this.initialized || this.paused || this.activeDesync !== null) {
      return false;
    }
    if (
      this.matchStatus !== MATCH_STATUS_ACTIVE &&
      !this.sandboxContinueEnabled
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
    this.nextTickDeadlineMs = performance.now() + SIM_TICK_MS;
    this.scheduleNextMetronomeWake(SIM_TICK_MS);
  }

  private scheduleNextMetronomeWake(delayMs: number): void {
    this.metronomeTimer = setTimeout(() => {
      this.metronomeTimer = null;
      if (!this.shouldRunMetronome()) {
        this.persistRoomMetaSync();
        return;
      }

      this.closeNextTickSync();

      if (!this.shouldRunMetronome()) {
        this.persistRoomMetaSync();
        return;
      }

      const now = performance.now();
      this.nextTickDeadlineMs += SIM_TICK_MS;
      if (now > this.nextTickDeadlineMs + SIM_TICK_MS * 2) {
        this.nextTickDeadlineMs = now + SIM_TICK_MS;
      }
      const nextDelay = Math.max(1, Math.round(this.nextTickDeadlineMs - now));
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
  }

  private persistRoomMetaSync(): void {
    let pendingBlob: Uint8Array | null = null;
    if (this.pendingCommands.length > 0) {
      pendingBlob = encodeBoundedPendingCommandsBlob(
        this.getCanonicalPendingCommandsSync(),
        this.roomConfig,
      );
    }
    this.ctx.storage.sql.exec(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
           match_status = ?, sandbox_continue = ?, pending_commands_blob = ?
       WHERE id = 1`,
      this.branchId,
      this.currentTick,
      this.paused ? 1 : 0,
      this.paused ? this.pausedBySlot : 0,
      this.matchStatus,
      this.sandboxContinueEnabled ? 1 : 0,
      pendingBlob,
    );
  }

  private setPausedStateSync(nextPaused: boolean, actorSlot: number): void {
    if (
      !nextPaused &&
      (this.activeDesync !== null ||
        (this.matchStatus !== MATCH_STATUS_ACTIVE && !this.sandboxContinueEnabled))
    ) {
      return;
    }
    this.paused = nextPaused;
    this.pausedBySlot =
      nextPaused && actorSlot >= 1 && actorSlot <= MAX_PLAYER_COUNT ? actorSlot : 0;
    this.syncMetronome();
    this.persistRoomMetaSync();
    this.broadcastBinary(
      encodeServerPauseStateFrame({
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
    subsystem: DesyncSubsystemName,
    hashesA: SubsystemHashes,
    hashesB: SubsystemHashes,
    hashA: number,
    hashB: number,
  ): void {
    this.activeDesync = {
      branchId: this.branchId,
      tick,
      slotA,
      slotB,
      subsystem,
      hashesA,
      hashesB,
    };
    this.paused = true;
    this.pausedBySlot = 0;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO room_desync (
           id, branch_id, tick, slot_a, slot_b, subsystem,
           units_a, buildings_a, economy_a, rng_a, flow_a, root_a,
           units_b, buildings_b, economy_b, rng_b, flow_b, root_b
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        this.branchId,
        tick,
        slotA,
        slotB,
        subsystem,
        hashesA.units >>> 0,
        hashesA.buildings >>> 0,
        hashesA.economy >>> 0,
        hashesA.rng >>> 0,
        hashesA.flow >>> 0,
        hashesA.root >>> 0,
        hashesB.units >>> 0,
        hashesB.buildings >>> 0,
        hashesB.economy >>> 0,
        hashesB.rng >>> 0,
        hashesB.flow >>> 0,
        hashesB.root >>> 0,
      );
      this.persistRoomMetaSync();
    });
    this.stopMetronome(false);
    this.broadcastBinary(
      encodeServerDesyncAlertFrame({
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
      encodeServerPauseStateFrame({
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
    hashes: SubsystemHashes,
    reportedStatus: MatchStatus,
  ): void {
    let reportsAtTick = this.tickHeartbeats.get(tick);
    if (reportsAtTick === undefined) {
      reportsAtTick = new Map<number, PeerHeartbeatReport>();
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
      const diff = findFirstDivergingSubsystem(otherReport.hashes, hashes);
      if (diff !== null) {
        this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE tick = ?', tick);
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

    // Corroborate or refute any uploaded Snapshot v6 stored at `tick`
    const snapRow = this.ctx.storage.sql
      .exec<SnapshotVerificationRow>(
        `SELECT uploader_slot, voter_mask, verified, root_hash
         FROM snapshots WHERE tick = ? AND branch_id = ?`,
        tick,
        this.branchId,
      )
      .toArray()[0];
    if (snapRow !== undefined) {
      const snapRoot = snapRow.root_hash >>> 0;
      const peerRoot = hashes.root >>> 0;
      if (snapRoot !== peerRoot) {
        this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE tick = ?', tick);
        const uploaderRep = reportsAtTick.get(snapRow.uploader_slot);
        if (uploaderRep !== undefined) {
          const diff = findFirstDivergingSubsystem(uploaderRep.hashes, hashes);
          if (diff !== null) {
            this.recordDesyncAndHaltSync(
              tick,
              snapRow.uploader_slot,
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
        const syntheticUploaderHashes: SubsystemHashes = {
          units: snapRoot,
          buildings: snapRoot,
          economy: snapRoot,
          rng: snapRoot,
          flow: snapRoot,
          root: snapRoot,
        };
        this.recordDesyncAndHaltSync(
          tick,
          snapRow.uploader_slot,
          slot,
          'root',
          syntheticUploaderHashes,
          hashes,
          snapRoot,
          peerRoot,
        );
        return;
      }

      const nextMask = snapRow.voter_mask | (1 << (slot - 1));
      const neededVotes = Math.min(2, Math.max(1, this.getConnectedPlayerCount()));
      const nextVerified =
        snapRow.verified !== 0 || countMaskBits(nextMask) >= neededVotes ? 1 : 0;
      if (nextMask !== snapRow.voter_mask || nextVerified !== snapRow.verified) {
        this.ctx.storage.sql.exec(
          'UPDATE snapshots SET voter_mask = ?, verified = ? WHERE tick = ?',
          nextMask,
          nextVerified,
          tick,
        );
      }
    }

    reportsAtTick.set(slot, { hashes, matchStatus: reportedStatus });

    // Post-match Victory / Defeat consensus -> stop 50 ms timer for clean Hibernation
    if (
      reportedStatus !== MATCH_STATUS_ACTIVE &&
      !this.sandboxContinueEnabled &&
      this.activeDesync === null
    ) {
      const connectedPlayers = this.getConnectedPlayerCount();
      const needed = Math.min(Math.max(1, connectedPlayers), 2);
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
          encodeServerPauseStateFrame({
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
      header = inspectSnapshotHeader(stateBlob, this.simVersion);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { accepted: false, reason: `Snapshot v6 header rejected: ${msg}` };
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
    if (!swarmConfigsEqual(header.config, this.roomConfig)) {
      return {
        accepted: false,
        reason: 'Snapshot SwarmSimConfig does not match room_meta config_blob',
      };
    }

    // Check against any peer heartbeats reported at targetTick & compute corroboration votes
    let voterMask = 1 << (uploaderSlot - 1);
    const reportsAtTick = this.tickHeartbeats.get(targetTick);
    if (reportsAtTick !== undefined) {
      for (const [peerSlot, rep] of reportsAtTick.entries()) {
        if ((rep.hashes.root >>> 0) !== (rootHash >>> 0)) {
          if (peerSlot !== uploaderSlot) {
            this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE tick = ?', targetTick);
            const syntheticUploaderHashes: SubsystemHashes = {
              units: rootHash >>> 0,
              buildings: rootHash >>> 0,
              economy: rootHash >>> 0,
              rng: rootHash >>> 0,
              flow: rootHash >>> 0,
              root: rootHash >>> 0,
            };
            this.recordDesyncAndHaltSync(
              targetTick,
              peerSlot,
              uploaderSlot,
              'root',
              rep.hashes,
              syntheticUploaderHashes,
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

    const neededVotes = Math.min(2, Math.max(1, this.getConnectedPlayerCount()));
    const verified = countMaskBits(voterMask) >= neededVotes ? 1 : 0;

    // Persist snapshot & checkpoint room_meta atomically
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO snapshots (
           tick, branch_id, uploader_slot, voter_mask, verified, root_hash, state_blob
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        targetTick,
        this.branchId,
        uploaderSlot,
        voterMask,
        verified,
        rootHash >>> 0,
        stateBlob,
      );
      this.ctx.storage.sql.exec(
        'UPDATE room_meta SET current_tick = ? WHERE id = 1',
        this.currentTick,
      );
      this.pruneSnapshotsSync();
    });

    if (verified === 0) {
      this.broadcastBinary(encodeServerHashCheckFrame(this.branchId, targetTick));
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
      slotSetToMask(prop.votedSlots),
      slotSetToMask(prop.declinedSlots),
    );
  }

  private encodeActiveRewindProposalFrameSync(activePlayers: number): Uint8Array {
    const prop = this.rewindProposal;
    if (prop === null) {
      throw new Error('No active rewindProposal');
    }
    const votesRequired = Math.floor(Math.max(1, activePlayers) / 2) + 1;
    const votedMask = slotSetToMask(prop.votedSlots);
    const declinedMask = slotSetToMask(prop.declinedSlots);
    return encodeServerRewindProposalFrame({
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
  ): RewindRpcResult {
    if ((branchId >>> 0) !== this.branchId) {
      return {
        committed: false,
        branchId: this.branchId,
        targetTick: this.currentTick,
        votesRequired: 0,
        votedCount: 0,
      };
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
    const votesRequired = Math.floor(activePlayers / 2) + 1;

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

    const votedCount = this.rewindProposal.votedSlots.size;
    if (votedCount < votesRequired) {
      this.persistRewindProposalSync();
      this.broadcastBinary(this.encodeActiveRewindProposalFrameSync(activePlayers));
      return {
        committed: false,
        branchId: this.branchId,
        targetTick,
        votesRequired,
        votedCount,
      };
    }

    const nextPaused = this.rewindProposal.pause ?? true;
    const nextBranchId = this.commitRewindSync(targetTick, nextPaused, voterSlot);
    return {
      committed: true,
      branchId: nextBranchId,
      targetTick,
      votesRequired,
      votedCount,
    };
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
    const activePlayers = Math.max(1, this.getConnectedPlayerCount());
    const votesRequired = Math.floor(activePlayers / 2) + 1;

    if (actorSlot === prop.proposerSlot) {
      this.rewindProposal = null;
      this.persistRewindProposalSync();
      this.broadcastBinary(
        encodeServerRewindProposalFrame({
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
    const declinedMask = slotSetToMask(prop.declinedSlots);
    const declinedConnected = countMaskBits(connectedMask & declinedMask);
    const possibleYesVotes = activePlayers - declinedConnected;

    if (prop.votedSlots.size === 0 || possibleYesVotes < votesRequired) {
      this.rewindProposal = null;
      this.persistRewindProposalSync();
      this.broadcastBinary(
        encodeServerRewindProposalFrame({
          proposerSlot: prop.proposerSlot,
          votesRequired,
          votedMask: slotSetToMask(prop.votedSlots),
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
      encodeServerSafeSpotDismissedFrame({
        branchId: this.branchId,
        safeSpotId: cleanId,
      }),
    );
  }

  private handleHostResetSync(
    actorSlot: number,
    payload: ClientHostResetPayload,
  ): void {
    const basePreset = getPresetConfig(payload.presetId);
    if (
      payload.mapLayoutId !== MAP_LAYOUT_CANYON &&
      payload.mapLayoutId !== MAP_LAYOUT_OPEN
    ) {
      throw new RangeError(`Invalid hostReset mapLayoutId: ${payload.mapLayoutId}`);
    }
    const baseWithLayout: SwarmSimConfig =
      payload.mapLayoutId === basePreset.mapLayoutId
        ? basePreset
        : Object.freeze({
            ...basePreset,
            mapLayoutId: payload.mapLayoutId,
          });
    let nextConfig = createCompetitiveConfig(
      baseWithLayout,
      this.roomConfig.playerCount,
    );
    if (this.roomConfig.rulesFlags !== nextConfig.rulesFlags) {
      nextConfig = Object.freeze({
        ...nextConfig,
        rulesFlags: this.roomConfig.rulesFlags,
      });
    }
    validateSwarmConfig(nextConfig);

    const nextSeed =
      (payload.seed >>> 0) !== 0 ? payload.seed >>> 0 : generateSeedU32();
    const nextBranchId = (this.branchId + 1) >>> 0;
    const nextPaused = payload.paused;
    const nextPausedBySlot =
      nextPaused && actorSlot >= 1 && actorSlot <= MAX_PLAYER_COUNT ? actorSlot : 0;
    const nextConfigBlob = writeSwarmConfigLE(nextConfig);

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE room_meta
         SET seed = ?, config_blob = ?, branch_id = ?, current_tick = 0,
             paused = ?, paused_by_slot = ?, match_status = ?,
             sandbox_continue = 0, pending_commands_blob = NULL
         WHERE id = 1`,
        nextSeed,
        nextConfigBlob,
        nextBranchId,
        nextPaused ? 1 : 0,
        nextPausedBySlot,
        MATCH_STATUS_ACTIVE,
      );
      this.ctx.storage.sql.exec('DELETE FROM room_desync');
      this.ctx.storage.sql.exec('DELETE FROM room_rewind_proposal');
      this.ctx.storage.sql.exec('DELETE FROM tick_commands');
      this.ctx.storage.sql.exec('DELETE FROM snapshots');
      this.ctx.storage.sql.exec('DELETE FROM safe_spots');
    });

    this.seed = nextSeed;
    this.roomConfig = nextConfig;
    this.branchId = nextBranchId;
    this.currentTick = 0;
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = MATCH_STATUS_ACTIVE;
    this.sandboxContinueEnabled = false;
    this.activeDesync = null;
    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.rewindProposal = null;
    this.tickHeartbeats.clear();
    this.activeCursorSlots.clear();

    this.syncMetronome();

    this.broadcastBinary(
      encodeServerRoomResetFrame({
        actorSlot,
        paused: this.paused,
        seed: this.seed,
        branchId: this.branchId,
        config: this.roomConfig,
      }),
    );
  }

  private relayPeerCursorEphemeral(
    senderWs: WebSocket,
    slot: number,
    payload: {
      readonly tool: 'inspect' | 'place' | 'remove';
      readonly buildingId: number;
      readonly tileX: number;
      readonly tileY: number;
    },
  ): void {
    const isLeave =
      payload.tileX < 0 ||
      payload.tileY < 0 ||
      payload.tileX >= this.roomConfig.width ||
      payload.tileY >= this.roomConfig.height;
    const now = performance.now();
    const prevAt = this.lastCursorRelayAtMs.get(slot);
    const withinCooldown =
      prevAt !== undefined && now - prevAt < CURSOR_MIN_RELAY_INTERVAL_MS;
    if (!isLeave) {
      if (withinCooldown) {
        return;
      }
      this.lastCursorRelayAtMs.set(slot, now);
      this.activeCursorSlots.add(slot);
    } else {
      const hadActiveCursor = this.activeCursorSlots.delete(slot);
      if (!hadActiveCursor && withinCooldown) {
        return;
      }
      this.lastCursorRelayAtMs.set(slot, now);
    }

    this.broadcastBinary(
      encodeServerPeerCursorFrame({
        slot,
        tool: isLeave ? 'inspect' : payload.tool,
        buildingId: isLeave ? 0 : payload.buildingId,
        tileX: isLeave ? -1 : payload.tileX,
        tileY: isLeave ? -1 : payload.tileY,
      }),
      senderWs,
    );
  }

  /**
   * Truncate-on-rewind: atomically increment `branch_id` (`b -> b + 1`), reset
   * `current_tick = targetTick`, delete `tick_commands`/`snapshots` `> targetTick`
   * and `safe_spots >= targetTick` inside `transactionSync` (`0` awaits, `0` copied rows)
   * BEFORE mutating in-memory `branchId` or broadcasting `remoteBranch`.
   */
  private commitRewindSync(
    targetTick: number,
    nextPaused: boolean,
    actorSlot: number,
    excludeWs?: WebSocket,
  ): number {
    const nextBranchId = (this.branchId + 1) >>> 0;
    const nextPausedBySlot =
      nextPaused && actorSlot >= 1 && actorSlot <= MAX_PLAYER_COUNT ? actorSlot : 0;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE room_meta
         SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
             match_status = ?, sandbox_continue = 0, pending_commands_blob = NULL
         WHERE id = 1`,
        nextBranchId,
        targetTick,
        nextPaused ? 1 : 0,
        nextPausedBySlot,
        MATCH_STATUS_ACTIVE,
      );
      this.ctx.storage.sql.exec('DELETE FROM room_desync');
      this.ctx.storage.sql.exec('DELETE FROM room_rewind_proposal');
      this.ctx.storage.sql.exec(
        'DELETE FROM tick_commands WHERE tick > ?',
        targetTick,
      );
      this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE tick > ?', targetTick);
      this.ctx.storage.sql.exec('DELETE FROM safe_spots WHERE tick >= ?', targetTick);
      this.ctx.storage.sql.exec(
        'UPDATE snapshots SET branch_id = ? WHERE tick <= ?',
        nextBranchId,
        targetTick,
      );
      this.ctx.storage.sql.exec(
        'UPDATE safe_spots SET branch_id = ? WHERE tick < ?',
        nextBranchId,
        targetTick,
      );
    });

    this.branchId = nextBranchId;
    this.currentTick = targetTick;
    this.paused = nextPaused;
    this.pausedBySlot = nextPausedBySlot;
    this.matchStatus = MATCH_STATUS_ACTIVE;
    this.sandboxContinueEnabled = false;
    this.activeDesync = null;
    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.rewindProposal = null;
    this.tickHeartbeats.clear();

    this.syncMetronome(excludeWs);

    this.broadcastBinary(
      encodeServerRemoteBranchFrame({
        paused: this.paused,
        actorSlot,
        branchId: this.branchId,
        targetTick: this.currentTick,
      }),
      excludeWs,
    );

    return nextBranchId;
  }

  private readCatchupBundleSync(options: CatchupQueryOptions): RoomCatchupBundle {
    const sql = this.ctx.storage.sql;
    let snapshot: RoomSnapshotRecord | null = null;

    if (options.ignoreSnapshots !== true && options.fromTick !== 0) {
      const snapRows = sql
        .exec<SnapshotSqlRow>(
          `SELECT tick, branch_id, root_hash, state_blob
           FROM snapshots
           WHERE tick <= ? AND verified = 1
           ORDER BY tick DESC
           LIMIT 1`,
          this.currentTick,
        )
        .toArray();
      const nearest = snapRows[0];
      if (nearest !== undefined) {
        snapshot = {
          tick: nearest.tick >>> 0,
          branchId: nearest.branch_id >>> 0,
          rootHash: nearest.root_hash >>> 0,
          stateBlob: toUint8Array(nearest.state_blob),
        };
      }
    }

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
        snapshot !== null && options.fromTick === undefined
          ? snapshot.tick
          : startAfterTick,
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
        votesRequired: Math.floor(activePlayers / 2) + 1,
        votedMask: slotSetToMask(this.rewindProposal.votedSlots),
        declinedMask: slotSetToMask(this.rewindProposal.declinedSlots),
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

  private pruneSnapshotsSync(): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM snapshots
       WHERE tick NOT IN (
         SELECT tick FROM snapshots
         ORDER BY tick DESC
         LIMIT ?
       )
       AND tick NOT IN (
         SELECT tick FROM safe_spots
       )`,
      NET_TUNING.maxRetainedSnapshots,
    );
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

  private sendBinarySafe(ws: WebSocket, bytes: Uint8Array): void {
    try {
      ws.send(bytes);
    } catch {
      // Ignore send errors on closing sockets
    }
  }

  private broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void {
    const sockets = this.getOpenSockets(excludeWs);
    for (let i = 0; i < sockets.length; i++) {
      const ws = sockets[i];
      if (ws !== undefined) {
        this.sendBinarySafe(ws, bytes);
      }
    }
  }
}
