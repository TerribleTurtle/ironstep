import {
  NET_TUNING,
  formatDefaultPlayerName,
  sanitizeDisplayName,
  toUint8Array,
} from '../protocol/index.ts';
import type {
  DigestSlotLabelsTuple,
  RoomDesyncRecord,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
} from '../protocol/index.ts';
import { decodeStoredRole } from './roomHelpers.ts';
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
import type {
  SnapshotVerificationRecord,
  UpsertSnapshotInput,
} from './roomSchema.ts';

const MAX_RETAINED_SPECTATORS = 64 as const;

type RoomMetaSqlRow = {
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

type MaxSlotSqlRow = {
  max_slot: number | null;
};

type RoomPlayerSqlRow = {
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

type RoomSpectatorSqlRow = {
  player_uid: string;
  token_sha256: ArrayBuffer;
};

type MaxTickSqlRow = {
  max_tick: number | null;
};

type CountSqlRow = {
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

type InsertedIdSqlRow = {
  id: number;
};

export interface StoredRoomMeta {
  readonly simVersion: string;
  readonly seed: number;
  readonly configBlob: Uint8Array;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: number;
  readonly sandboxContinue: boolean;
  readonly pendingCommandsBlob: Uint8Array | null;
  readonly inLobby: boolean;
  readonly lobbyReadyMask: number;
  readonly lobbyLaunchAtMs: number;
}

export interface InitRoomMetaInput {
  readonly simVersion: string;
  readonly seed: number;
  readonly configBlob: Uint8Array;
  readonly paused: boolean;
  readonly matchStatus: number;
  readonly inLobby: boolean;
}

export interface UpdateRoomMetaInput {
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: number;
  readonly sandboxContinue: boolean;
  readonly pendingCommandsBlob: Uint8Array | null;
  readonly inLobby: boolean;
  readonly lobbyReadyMask: number;
  readonly lobbyLaunchAtMs: number;
}

export interface RoomResetStoreInput {
  readonly seed: number;
  readonly configBlob: Uint8Array;
  readonly nextBranchId: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: number;
  readonly enterLobby: boolean;
}

export interface RewindCommitStoreInput {
  readonly nextBranchId: number;
  readonly targetTick: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: number;
}

export interface InsertPlayerInput {
  readonly slot: number;
  readonly playerUid: string;
  readonly role: RoomRole;
  readonly tokenSha256: Uint8Array;
  readonly displayName: string;
}

export interface StoredPlayerAuthRow {
  readonly slot: number;
  readonly playerUid: string;
  readonly role: RoomRole;
  readonly tokenSha256: Uint8Array;
}

export interface StoredSpectatorAuthRow {
  readonly playerUid: string;
  readonly tokenSha256: Uint8Array;
}

export interface StoredRewindProposalRow {
  readonly branchId: number;
  readonly targetTick: number;
  readonly proposerSlot: number;
  readonly pauseCode: number;
  readonly reasonCode: number;
  readonly votedMask: number;
  readonly declinedMask: number;
}

/**
 * Synchronous typed SQLite repository over a Durable Object's `SqlStorage`.
 * Multi-statement atomicity remains owned by the caller's `ctx.storage.transactionSync(...)`.
 */
export class RoomSqlStore {
  private readonly sql: SqlStorage;

  public constructor(sql: SqlStorage) {
    this.sql = sql;
  }

  // --- Schema & room_meta ---

  public hasRoomMetaTable(): boolean {
    return hasRoomMetaTable(this.sql);
  }

  public ensureMetaLobbyColumns(): void {
    ensureRoomMetaLobbyColumnsSync(this.sql);
  }

  public readRoomMeta(): StoredRoomMeta | null {
    const row = this.sql
      .exec<RoomMetaSqlRow>(
        `SELECT sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
                match_status, sandbox_continue, pending_commands_blob,
                in_lobby, lobby_ready_mask, lobby_launch_at_ms
         FROM room_meta WHERE id = 1`,
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    return {
      simVersion: row.sim_version,
      seed: row.seed >>> 0,
      configBlob: toUint8Array(row.config_blob),
      branchId: row.branch_id >>> 0,
      currentTick: row.current_tick >>> 0,
      paused: row.paused !== 0,
      pausedBySlot: row.paused_by_slot >>> 0,
      matchStatus: row.match_status,
      sandboxContinue: row.sandbox_continue !== 0,
      pendingCommandsBlob:
        row.pending_commands_blob !== null
          ? toUint8Array(row.pending_commands_blob)
          : null,
      inLobby: row.in_lobby !== 0,
      lobbyReadyMask: row.lobby_ready_mask,
      lobbyLaunchAtMs: row.lobby_launch_at_ms,
    };
  }

  public initRoomMeta(input: InitRoomMetaInput): void {
    ensureRoomSchema(this.sql);
    this.sql.exec(
      `INSERT INTO room_meta (
         id, sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
         match_status, in_lobby, lobby_ready_mask, lobby_launch_at_ms
       ) VALUES (1, ?, ?, ?, 0, 0, ?, 0, ?, ?, 0, 0)`,
      input.simVersion,
      input.seed,
      input.configBlob,
      input.paused ? 1 : 0,
      input.matchStatus,
      input.inLobby ? 1 : 0,
    );
  }

  public updateCurrentTick(tick: number): void {
    this.sql.exec(
      'UPDATE room_meta SET current_tick = ? WHERE id = 1',
      tick >>> 0,
    );
  }

  public updatePendingCommandsBlob(blob: Uint8Array | null): void {
    this.sql.exec(
      'UPDATE room_meta SET pending_commands_blob = ? WHERE id = 1',
      blob,
    );
  }

  public updateRoomMeta(input: UpdateRoomMetaInput): void {
    this.sql.exec(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
           match_status = ?, sandbox_continue = ?, pending_commands_blob = ?,
           in_lobby = ?, lobby_ready_mask = ?, lobby_launch_at_ms = ?
       WHERE id = 1`,
      input.branchId,
      input.currentTick,
      input.paused ? 1 : 0,
      input.paused ? input.pausedBySlot : 0,
      input.matchStatus,
      input.sandboxContinue ? 1 : 0,
      input.pendingCommandsBlob,
      input.inLobby ? 1 : 0,
      input.lobbyReadyMask & 0xff,
      input.lobbyLaunchAtMs,
    );
  }

  public updateLobbyColumns(
    inLobby: boolean,
    readyMask: number,
    launchAtMs: number,
  ): void {
    this.sql.exec(
      `UPDATE room_meta
       SET in_lobby = ?, lobby_ready_mask = ?, lobby_launch_at_ms = ?
       WHERE id = 1`,
      inLobby ? 1 : 0,
      readyMask & 0xff,
      launchAtMs,
    );
  }

  public applyLobbyConfigUpdate(seed: number, configBlob: Uint8Array): void {
    this.sql.exec(
      `UPDATE room_meta
       SET seed = ?, config_blob = ?, lobby_ready_mask = 0, lobby_launch_at_ms = 0
       WHERE id = 1`,
      seed,
      configBlob,
    );
    clearAllSnapshotsSync(this.sql);
  }

  public applyRoomReset(input: RoomResetStoreInput): void {
    this.sql.exec(
      `UPDATE room_meta
       SET seed = ?, config_blob = ?, branch_id = ?, current_tick = 0,
          paused = ?, paused_by_slot = ?, match_status = ?,
          sandbox_continue = 0, pending_commands_blob = NULL,
          in_lobby = ?, lobby_ready_mask = 0, lobby_launch_at_ms = 0
       WHERE id = 1`,
      input.seed,
      input.configBlob,
      input.nextBranchId,
      input.paused ? 1 : 0,
      input.pausedBySlot,
      input.matchStatus,
      input.enterLobby ? 1 : 0,
    );
    clearRoomDesyncSync(this.sql);
    this.sql.exec('DELETE FROM room_rewind_proposal');
    this.sql.exec('DELETE FROM tick_commands');
    clearAllSnapshotsSync(this.sql);
    this.sql.exec('DELETE FROM safe_spots');
  }

  public applyRewindCommit(input: RewindCommitStoreInput): void {
    this.sql.exec(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
           match_status = ?, sandbox_continue = 0, pending_commands_blob = NULL
       WHERE id = 1`,
      input.nextBranchId,
      input.targetTick,
      input.paused ? 1 : 0,
      input.pausedBySlot,
      input.matchStatus,
    );
    clearRoomDesyncSync(this.sql);
    this.sql.exec('DELETE FROM room_rewind_proposal');
    this.sql.exec('DELETE FROM tick_commands WHERE tick > ?', input.targetTick);
    truncateAndRebranchSnapshotsSync(
      this.sql,
      input.targetTick,
      input.nextBranchId,
    );
    this.sql.exec('DELETE FROM safe_spots WHERE tick >= ?', input.targetTick);
    this.sql.exec(
      'UPDATE safe_spots SET branch_id = ? WHERE tick < ?',
      input.nextBranchId,
      input.targetTick,
    );
  }

  // --- Players & Spectators ---

  public updatePlayerDisplayName(slot: number, displayName: string): void {
    this.sql.exec(
      'UPDATE room_players SET display_name = ? WHERE slot = ?',
      displayName,
      slot,
    );
  }

  public insertSpectatorAndPrune(
    playerUid: string,
    tokenSha256: Uint8Array,
  ): void {
    this.sql.exec(
      'INSERT INTO room_spectators (player_uid, token_sha256) VALUES (?, ?)',
      playerUid,
      tokenSha256,
    );
    this.sql.exec(
      `DELETE FROM room_spectators
       WHERE rowid NOT IN (
         SELECT rowid FROM room_spectators
         ORDER BY rowid DESC
         LIMIT ?
       )`,
      MAX_RETAINED_SPECTATORS,
    );
  }

  public readTakenPlayerSlots(): ReadonlySet<number> {
    const rows = this.sql
      .exec<{ slot: number }>('SELECT slot FROM room_players ORDER BY slot ASC')
      .toArray();
    const taken = new Set<number>();
    for (let i = 0; i < rows.length; i++) {
      const slot = rows[i]?.slot;
      if (slot !== undefined) {
        taken.add(slot);
      }
    }
    return taken;
  }

  public insertPlayer(input: InsertPlayerInput): void {
    this.sql.exec(
      `INSERT INTO room_players (slot, player_uid, role, token_sha256, display_name)
       VALUES (?, ?, ?, ?, ?)`,
      input.slot,
      input.playerUid,
      input.role,
      input.tokenSha256,
      input.displayName,
    );
  }

  public getMaxClaimedPlayerSlot(): number {
    const row = this.sql
      .exec<MaxSlotSqlRow>('SELECT MAX(slot) AS max_slot FROM room_players')
      .toArray()[0];
    return row?.max_slot ?? 0;
  }

  public readPlayerAuthRows(): readonly StoredPlayerAuthRow[] {
    const rows = this.sql
      .exec<RoomPlayerSqlRow>(
        'SELECT slot, player_uid, role, token_sha256, display_name FROM room_players ORDER BY slot ASC',
      )
      .toArray();
    return rows.map((row) => ({
      slot: row.slot,
      playerUid: row.player_uid,
      role: decodeStoredRole(row.role),
      tokenSha256: toUint8Array(row.token_sha256),
    }));
  }

  public findSpectatorByTokenHash(
    tokenHash: Uint8Array,
  ): StoredSpectatorAuthRow | null {
    const row = this.sql
      .exec<RoomSpectatorSqlRow>(
        'SELECT player_uid, token_sha256 FROM room_spectators WHERE token_sha256 = ? LIMIT 1',
        tokenHash,
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    return {
      playerUid: row.player_uid,
      tokenSha256: toUint8Array(row.token_sha256),
    };
  }

  public readPlayerProfiles(
    playerCount: number,
    connectedMask: number,
  ): RoomPlayerProfile[] {
    const rows = this.sql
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
          sanitizeDisplayName(row.display_name) ??
          formatDefaultPlayerName(row.slot),
        connected: (connectedMask & (1 << (row.slot - 1))) !== 0,
      });
    }
    return out;
  }

  // --- Tick Commands ---

  public readMaxCommandTick(): number {
    const row = this.sql
      .exec<MaxTickSqlRow>('SELECT MAX(tick) AS max_tick FROM tick_commands')
      .toArray()[0];
    return (row?.max_tick ?? 0) >>> 0;
  }

  public readTickCommandCount(): number {
    const row = this.sql
      .exec<CountSqlRow>('SELECT COUNT(*) AS cnt FROM tick_commands')
      .toArray()[0];
    return row?.cnt ?? 0;
  }

  public insertTickCommandsAndClearPending(
    tick: number,
    commandsBlob: Uint8Array,
  ): void {
    this.sql.exec(
      'INSERT INTO tick_commands (tick, commands_blob) VALUES (?, ?)',
      tick,
      commandsBlob,
    );
    this.sql.exec('UPDATE room_meta SET pending_commands_blob = NULL WHERE id = 1');
  }

  public readTickCommandsUpTo(maxTick: number): readonly RoomTickCommandRow[] {
    const rows = this.sql
      .exec<TickCommandSqlRow>(
        'SELECT tick, commands_blob FROM tick_commands WHERE tick <= ? ORDER BY tick ASC',
        maxTick,
      )
      .toArray();
    return rows.map((row) => ({
      tick: row.tick >>> 0,
      commandsBlob: toUint8Array(row.commands_blob),
    }));
  }

  public readTickCommandsRange(
    afterTick: number,
    maxTick: number,
  ): RoomTickCommandRow[] {
    const rows = this.sql
      .exec<TickCommandSqlRow>(
        `SELECT tick, commands_blob
         FROM tick_commands
         WHERE tick > ? AND tick <= ?
         ORDER BY tick ASC`,
        afterTick,
        maxTick,
      )
      .toArray();
    return rows.map((row) => ({
      tick: row.tick >>> 0,
      commandsBlob: toUint8Array(row.commands_blob),
    }));
  }

  // --- Snapshots (delegating to roomSchema.ts) ---

  public readMaxVerifiedSnapshotTick(branchId: number): number {
    return readMaxVerifiedSnapshotTickSync(this.sql, branchId);
  }

  public readVerifiedSnapshotTicks(): number[] {
    return readVerifiedSnapshotTicksSync(this.sql);
  }

  public readLatestVerifiedSnapshot(maxTick: number): RoomSnapshotRecord | null {
    return readLatestVerifiedSnapshotSync(this.sql, maxTick);
  }

  public readSnapshotVerification(
    branchId: number,
    tick: number,
  ): SnapshotVerificationRecord | null {
    return readSnapshotVerificationSync(this.sql, branchId, tick);
  }

  public updateSnapshotVerification(
    tick: number,
    voterMask: number,
    verified: number,
  ): void {
    updateSnapshotVerificationSync(this.sql, tick, voterMask, verified);
  }

  public promoteSoleSurvivorSnapshots(connectedMask: number): void {
    promoteSoleSurvivorSnapshotsSync(this.sql, connectedMask);
  }

  public upsertSnapshot(input: UpsertSnapshotInput): void {
    upsertSnapshotSync(this.sql, input);
  }

  public deleteSnapshotAtTick(tick: number): void {
    deleteSnapshotAtTickSync(this.sql, tick);
  }

  public pruneSnapshots(): void {
    pruneSnapshotsSync(this.sql);
  }

  // --- Desync (delegating to roomSchema.ts) ---

  public readRoomDesync<TSlotLabel extends string>(
    branchId: number,
    slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
  ): RoomDesyncRecord<TSlotLabel> | null {
    return readRoomDesyncSync(this.sql, branchId, slotLabels);
  }

  public upsertRoomDesync<TSlotLabel extends string>(
    record: RoomDesyncRecord<TSlotLabel>,
  ): void {
    upsertRoomDesyncSync(this.sql, record);
  }

  // --- Rewind Proposal ---

  public readRewindProposal(): StoredRewindProposalRow | null {
    const row = this.sql
      .exec<RewindProposalSqlRow>(
        `SELECT branch_id, target_tick, proposer_slot, pause_code, reason_code,
                voted_mask, declined_mask
         FROM room_rewind_proposal WHERE id = 1`,
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    return {
      branchId: row.branch_id >>> 0,
      targetTick: row.target_tick >>> 0,
      proposerSlot: row.proposer_slot,
      pauseCode: row.pause_code,
      reasonCode: row.reason_code,
      votedMask: row.voted_mask,
      declinedMask: row.declined_mask,
    };
  }

  public upsertRewindProposal(row: StoredRewindProposalRow): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO room_rewind_proposal (
         id, branch_id, target_tick, proposer_slot, pause_code, reason_code,
         voted_mask, declined_mask
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
      row.branchId,
      row.targetTick,
      row.proposerSlot,
      row.pauseCode,
      row.reasonCode,
      row.votedMask,
      row.declinedMask,
    );
  }

  public clearRewindProposal(): void {
    this.sql.exec('DELETE FROM room_rewind_proposal');
  }

  // --- Safe Spots ---

  public insertSafeSpotAndPrune(
    branchId: number,
    tick: number,
    reason: string,
    createdAt: number,
  ): number {
    const inserted = this.sql
      .exec<InsertedIdSqlRow>(
        `INSERT INTO safe_spots (branch_id, tick, reason, created_at)
         VALUES (?, ?, ?, ?)
         RETURNING id`,
        branchId,
        tick,
        reason,
        createdAt,
      )
      .one();

    this.sql.exec(
      `DELETE FROM safe_spots
       WHERE id NOT IN (
         SELECT id FROM safe_spots
         ORDER BY id DESC
         LIMIT ?
       )`,
      NET_TUNING.maxSafeSpots,
    );

    return inserted.id >>> 0;
  }

  public deleteSafeSpot(safeSpotId: number): void {
    this.sql.exec('DELETE FROM safe_spots WHERE id = ?', safeSpotId >>> 0);
  }

  public readSafeSpots(): RoomSafeSpotRecord[] {
    const rows = this.sql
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
}
