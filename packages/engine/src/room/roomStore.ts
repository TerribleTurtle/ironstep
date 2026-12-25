import {
  NET_TUNING,
  formatDefaultPlayerName,
  sanitizeDisplayName,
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
import {
  readSqlBlob,
  readSqlNullableBlob,
  readSqlNullableNumber,
  readSqlNumber,
  readSqlString,
} from './sqlPort.ts';
import type { RoomSqlPort } from './sqlPort.ts';

const MAX_RETAINED_SPECTATORS = 64 as const;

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
  readonly tickDirty: boolean;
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
 * Host-agnostic synchronous typed SQLite repository over `RoomSqlPort`.
 * Multi-statement atomicity is executed via `RoomSqlPort.transactionSync(...)`.
 */
export class RoomSqlStore {
  private readonly sql: RoomSqlPort;

  public constructor(sql: RoomSqlPort) {
    this.sql = sql;
  }

  public transactionSync<T>(fn: () => T): T {
    return this.sql.transactionSync(fn);
  }

  // --- Schema & room_meta ---

  public hasRoomMetaTable(): boolean {
    return hasRoomMetaTable(this.sql);
  }

  public ensureMetaLobbyColumns(): void {
    ensureRoomMetaLobbyColumnsSync(this.sql);
  }

  public readRoomMeta(): StoredRoomMeta | null {
    const row = this.sql.query(
      `SELECT sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
              match_status, sandbox_continue, pending_commands_blob,
              in_lobby, lobby_ready_mask, lobby_launch_at_ms, tick_dirty
       FROM room_meta WHERE id = 1`,
    )[0];
    if (row === undefined) {
      return null;
    }
    return {
      simVersion: readSqlString(row, 'sim_version'),
      seed: readSqlNumber(row, 'seed') >>> 0,
      configBlob: readSqlBlob(row, 'config_blob'),
      branchId: readSqlNumber(row, 'branch_id') >>> 0,
      currentTick: readSqlNumber(row, 'current_tick') >>> 0,
      paused: readSqlNumber(row, 'paused') !== 0,
      pausedBySlot: readSqlNumber(row, 'paused_by_slot') >>> 0,
      matchStatus: readSqlNumber(row, 'match_status'),
      sandboxContinue: readSqlNumber(row, 'sandbox_continue') !== 0,
      pendingCommandsBlob: readSqlNullableBlob(row, 'pending_commands_blob'),
      inLobby: readSqlNumber(row, 'in_lobby') !== 0,
      lobbyReadyMask: readSqlNumber(row, 'lobby_ready_mask'),
      lobbyLaunchAtMs: readSqlNumber(row, 'lobby_launch_at_ms'),
      tickDirty: (readSqlNullableNumber(row, 'tick_dirty') ?? 0) !== 0,
    };
  }

  public initRoomMeta(input: InitRoomMetaInput): void {
    ensureRoomSchema(this.sql);
    this.sql.run(
      `INSERT INTO room_meta (
         id, sim_version, seed, config_blob, branch_id, current_tick, paused, paused_by_slot,
         match_status, in_lobby, lobby_ready_mask, lobby_launch_at_ms, tick_dirty
       ) VALUES (1, ?, ?, ?, 0, 0, ?, 0, ?, ?, 0, 0, 0)`,
      input.simVersion,
      input.seed,
      input.configBlob,
      input.paused ? 1 : 0,
      input.matchStatus,
      input.inLobby ? 1 : 0,
    );
  }

  public updateCurrentTick(tick: number): void {
    this.sql.run(
      'UPDATE room_meta SET current_tick = ?, tick_dirty = 0 WHERE id = 1',
      tick >>> 0,
    );
  }

  public markTickDirty(): void {
    this.sql.run('UPDATE room_meta SET tick_dirty = 1 WHERE id = 1');
  }

  public updatePendingCommandsBlob(blob: Uint8Array | null): void {
    this.sql.run(
      'UPDATE room_meta SET pending_commands_blob = ? WHERE id = 1',
      blob,
    );
  }

  public updateRoomMeta(input: UpdateRoomMetaInput): void {
    this.sql.run(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
           match_status = ?, sandbox_continue = ?, pending_commands_blob = ?,
           in_lobby = ?, lobby_ready_mask = ?, lobby_launch_at_ms = ?, tick_dirty = 0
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
    this.sql.run(
      `UPDATE room_meta
       SET in_lobby = ?, lobby_ready_mask = ?, lobby_launch_at_ms = ?
       WHERE id = 1`,
      inLobby ? 1 : 0,
      readyMask & 0xff,
      launchAtMs,
    );
  }

  public applyLobbyConfigUpdate(seed: number, configBlob: Uint8Array): void {
    this.sql.run(
      `UPDATE room_meta
       SET seed = ?, config_blob = ?, lobby_ready_mask = 0, lobby_launch_at_ms = 0
       WHERE id = 1`,
      seed,
      configBlob,
    );
    clearAllSnapshotsSync(this.sql);
  }

  public applyRoomReset(input: RoomResetStoreInput): void {
    this.sql.run(
      `UPDATE room_meta
       SET seed = ?, config_blob = ?, branch_id = ?, current_tick = 0,
          paused = ?, paused_by_slot = ?, match_status = ?,
          sandbox_continue = 0, pending_commands_blob = NULL,
          in_lobby = ?, lobby_ready_mask = 0, lobby_launch_at_ms = 0, tick_dirty = 0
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
    this.sql.run('DELETE FROM room_rewind_proposal');
    this.sql.run('DELETE FROM tick_commands');
    clearAllSnapshotsSync(this.sql);
    this.sql.run('DELETE FROM safe_spots');
  }

  public applyRewindCommit(input: RewindCommitStoreInput): void {
    this.sql.run(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, paused = ?, paused_by_slot = ?,
           match_status = ?, sandbox_continue = 0, pending_commands_blob = NULL, tick_dirty = 0
       WHERE id = 1`,
      input.nextBranchId,
      input.targetTick,
      input.paused ? 1 : 0,
      input.pausedBySlot,
      input.matchStatus,
    );
    clearRoomDesyncSync(this.sql);
    this.sql.run('DELETE FROM room_rewind_proposal');
    this.sql.run('DELETE FROM tick_commands WHERE tick > ?', input.targetTick);
    truncateAndRebranchSnapshotsSync(
      this.sql,
      input.targetTick,
      input.nextBranchId,
    );
    this.sql.run('DELETE FROM safe_spots WHERE tick >= ?', input.targetTick);
    this.sql.run(
      'UPDATE safe_spots SET branch_id = ? WHERE tick < ?',
      input.nextBranchId,
      input.targetTick,
    );
  }

  public applyWakeTickRecovery(nextBranchId: number, targetTick: number): void {
    this.sql.run(
      `UPDATE room_meta
       SET branch_id = ?, current_tick = ?, pending_commands_blob = NULL, tick_dirty = 0
       WHERE id = 1`,
      nextBranchId,
      targetTick,
    );
    this.sql.run('DELETE FROM room_rewind_proposal');
    this.sql.run('DELETE FROM tick_commands WHERE tick > ?', targetTick);
    truncateAndRebranchSnapshotsSync(this.sql, targetTick, nextBranchId);
    this.sql.run('DELETE FROM safe_spots WHERE tick >= ?', targetTick);
    this.sql.run(
      'UPDATE safe_spots SET branch_id = ? WHERE tick < ?',
      nextBranchId,
      targetTick,
    );
  }

  // --- Players & Spectators ---

  public updatePlayerDisplayName(slot: number, displayName: string): void {
    this.sql.run(
      'UPDATE room_players SET display_name = ? WHERE slot = ?',
      displayName,
      slot,
    );
  }

  public insertSpectatorAndPrune(
    playerUid: string,
    tokenSha256: Uint8Array,
  ): void {
    this.sql.run(
      'INSERT INTO room_spectators (player_uid, token_sha256) VALUES (?, ?)',
      playerUid,
      tokenSha256,
    );
    this.sql.run(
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
    const rows = this.sql.query(
      'SELECT slot FROM room_players ORDER BY slot ASC',
    );
    const taken = new Set<number>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row !== undefined) {
        taken.add(readSqlNumber(row, 'slot'));
      }
    }
    return taken;
  }

  public insertPlayer(input: InsertPlayerInput): void {
    this.sql.run(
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
    const row = this.sql.query(
      'SELECT MAX(slot) AS max_slot FROM room_players',
    )[0];
    if (row === undefined) {
      return 0;
    }
    return readSqlNullableNumber(row, 'max_slot') ?? 0;
  }

  public readPlayerAuthRows(): readonly StoredPlayerAuthRow[] {
    const rows = this.sql.query(
      'SELECT slot, player_uid, role, token_sha256, display_name FROM room_players ORDER BY slot ASC',
    );
    return rows.map((row) => ({
      slot: readSqlNumber(row, 'slot'),
      playerUid: readSqlString(row, 'player_uid'),
      role: decodeStoredRole(readSqlString(row, 'role')),
      tokenSha256: readSqlBlob(row, 'token_sha256'),
    }));
  }

  public findSpectatorByTokenHash(
    tokenHash: Uint8Array,
  ): StoredSpectatorAuthRow | null {
    const row = this.sql.query(
      'SELECT player_uid, token_sha256 FROM room_spectators WHERE token_sha256 = ? LIMIT 1',
      tokenHash,
    )[0];
    if (row === undefined) {
      return null;
    }
    return {
      playerUid: readSqlString(row, 'player_uid'),
      tokenSha256: readSqlBlob(row, 'token_sha256'),
    };
  }

  public readPlayerProfiles(
    playerCount: number,
    connectedMask: number,
  ): RoomPlayerProfile[] {
    const rows = this.sql.query(
      'SELECT slot, role, display_name FROM room_players ORDER BY slot ASC',
    );
    const out: RoomPlayerProfile[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) continue;
      const slot = readSqlNumber(row, 'slot');
      if (slot < 1 || slot > playerCount) continue;
      const role = readSqlString(row, 'role');
      const displayName = readSqlString(row, 'display_name');
      out.push({
        slot,
        role: role === 'host' ? 'host' : 'guest',
        displayName:
          sanitizeDisplayName(displayName) ?? formatDefaultPlayerName(slot),
        connected: (connectedMask & (1 << (slot - 1))) !== 0,
      });
    }
    return out;
  }

  // --- Tick Commands ---

  public readMaxCommandTick(): number {
    const row = this.sql.query(
      'SELECT MAX(tick) AS max_tick FROM tick_commands',
    )[0];
    if (row === undefined) {
      return 0;
    }
    return (readSqlNullableNumber(row, 'max_tick') ?? 0) >>> 0;
  }

  public readTickCommandCount(): number {
    const row = this.sql.query('SELECT COUNT(*) AS cnt FROM tick_commands')[0];
    if (row === undefined) {
      return 0;
    }
    return readSqlNumber(row, 'cnt');
  }

  public insertTickCommandsAndClearPending(
    tick: number,
    commandsBlob: Uint8Array,
  ): void {
    this.sql.run(
      'INSERT INTO tick_commands (tick, commands_blob) VALUES (?, ?)',
      tick,
      commandsBlob,
    );
    this.sql.run(
      'UPDATE room_meta SET current_tick = ?, pending_commands_blob = NULL, tick_dirty = 0 WHERE id = 1',
      tick >>> 0,
    );
  }

  public readTickCommandsUpTo(maxTick: number): readonly RoomTickCommandRow[] {
    const rows = this.sql.query(
      'SELECT tick, commands_blob FROM tick_commands WHERE tick <= ? ORDER BY tick ASC',
      maxTick,
    );
    return rows.map((row) => ({
      tick: readSqlNumber(row, 'tick') >>> 0,
      commandsBlob: readSqlBlob(row, 'commands_blob'),
    }));
  }

  public readTickCommandsRange(
    afterTick: number,
    maxTick: number,
  ): RoomTickCommandRow[] {
    const rows = this.sql.query(
      `SELECT tick, commands_blob
       FROM tick_commands
       WHERE tick > ? AND tick <= ?
       ORDER BY tick ASC`,
      afterTick,
      maxTick,
    );
    return rows.map((row) => ({
      tick: readSqlNumber(row, 'tick') >>> 0,
      commandsBlob: readSqlBlob(row, 'commands_blob'),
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
    const row = this.sql.query(
      `SELECT branch_id, target_tick, proposer_slot, pause_code, reason_code,
              voted_mask, declined_mask
       FROM room_rewind_proposal WHERE id = 1`,
    )[0];
    if (row === undefined) {
      return null;
    }
    return {
      branchId: readSqlNumber(row, 'branch_id') >>> 0,
      targetTick: readSqlNumber(row, 'target_tick') >>> 0,
      proposerSlot: readSqlNumber(row, 'proposer_slot'),
      pauseCode: readSqlNumber(row, 'pause_code'),
      reasonCode: readSqlNumber(row, 'reason_code'),
      votedMask: readSqlNumber(row, 'voted_mask'),
      declinedMask: readSqlNumber(row, 'declined_mask'),
    };
  }

  public upsertRewindProposal(row: StoredRewindProposalRow): void {
    this.sql.run(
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
    this.sql.run('DELETE FROM room_rewind_proposal');
  }

  // --- Safe Spots ---

  public insertSafeSpotAndPrune(
    branchId: number,
    tick: number,
    reason: string,
    createdAt: number,
  ): number {
    return this.sql.transactionSync(() => {
      const inserted = this.sql.queryOne(
        `INSERT INTO safe_spots (branch_id, tick, reason, created_at)
         VALUES (?, ?, ?, ?)
         RETURNING id`,
        branchId,
        tick,
        reason,
        createdAt,
      );

      this.sql.run(
        `DELETE FROM safe_spots
         WHERE id NOT IN (
           SELECT id FROM safe_spots
           ORDER BY id DESC
           LIMIT ?
         )`,
        NET_TUNING.maxSafeSpots,
      );

      return readSqlNumber(inserted, 'id') >>> 0;
    });
  }

  public deleteSafeSpot(safeSpotId: number): boolean {
    const deleted = this.sql.query(
      'DELETE FROM safe_spots WHERE id = ? RETURNING id',
      safeSpotId >>> 0,
    );
    return deleted.length > 0;
  }

  public readSafeSpots(): RoomSafeSpotRecord[] {
    const rows = this.sql.query(
      `SELECT id, branch_id, tick, reason, created_at
       FROM safe_spots
       ORDER BY id DESC
       LIMIT ?`,
      NET_TUNING.maxSafeSpots,
    );
    return rows.map((row) => ({
      id: readSqlNumber(row, 'id') >>> 0,
      branchId: readSqlNumber(row, 'branch_id') >>> 0,
      tick: readSqlNumber(row, 'tick') >>> 0,
      reason: readSqlString(row, 'reason'),
      createdAt: readSqlNumber(row, 'created_at'),
    }));
  }
}
