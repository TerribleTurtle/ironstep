import {
  DEFAULT_DIGEST_SLOT_LABELS,
  NET_TUNING,
  toUint8Array,
} from '../protocol/index.ts';
import type {
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  DigestSubsystemName,
  RoomDesyncRecord,
  RoomSnapshotRecord,
} from '../protocol/index.ts';

type SqliteMasterRow = {
  name: string;
};

type MaxTickSqlRow = {
  max_tick: number | null;
};

type SnapshotTickSqlRow = {
  tick: number;
};

type SnapshotSqlRow = {
  tick: number;
  branch_id: number;
  root_hash: number;
  state_blob: ArrayBuffer;
};

type SnapshotVerificationSqlRow = {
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
  slot0_a: number;
  slot1_a: number;
  slot2_a: number;
  slot3_a: number;
  slot4_a: number;
  root_a: number;
  slot0_b: number;
  slot1_b: number;
  slot2_b: number;
  slot3_b: number;
  slot4_b: number;
  root_b: number;
};

export interface SnapshotVerificationRecord {
  readonly uploaderSlot: number;
  readonly voterMask: number;
  readonly verified: number;
  readonly rootHash: number;
}

export interface UpsertSnapshotInput {
  readonly tick: number;
  readonly branchId: number;
  readonly uploaderSlot: number;
  readonly voterMask: number;
  readonly verified: number;
  readonly rootHash: number;
  readonly stateBlob: Uint8Array;
}

function decodeStoredSubsystem<TSlotLabel extends string>(
  raw: string,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): DigestSubsystemName<TSlotLabel> {
  if (raw === 'root') {
    return 'root';
  }
  for (let i = 0; i < 5; i++) {
    const label = slotLabels[i];
    if (label === raw) {
      return label;
    }
  }
  return 'root';
}

/**
 * Read-only probe against `sqlite_master` so hibernated rooms rehydrate on wake
 * while unopened/invalid room probes create zero SQLite tables.
 */
export function hasRoomMetaTable(sql: SqlStorage): boolean {
  const row = sql
    .exec<SqliteMasterRow>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_meta' LIMIT 1",
    )
    .toArray()[0];
  return row !== undefined;
}

type PragmaTableInfoRow = {
  cid: number;
  name: string;
};

const CREATE_ROOM_DESYNC_SQL = `
  CREATE TABLE IF NOT EXISTS room_desync (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    branch_id INTEGER NOT NULL,
    tick INTEGER NOT NULL,
    slot_a INTEGER NOT NULL,
    slot_b INTEGER NOT NULL,
    subsystem TEXT NOT NULL,
    slot0_a INTEGER NOT NULL,
    slot1_a INTEGER NOT NULL,
    slot2_a INTEGER NOT NULL,
    slot3_a INTEGER NOT NULL,
    slot4_a INTEGER NOT NULL,
    root_a INTEGER NOT NULL,
    slot0_b INTEGER NOT NULL,
    slot1_b INTEGER NOT NULL,
    slot2_b INTEGER NOT NULL,
    slot3_b INTEGER NOT NULL,
    slot4_b INTEGER NOT NULL,
    root_b INTEGER NOT NULL
  );
`;

/**
 * Ensures an existing `room_desync` table uses canonical `slot0_a..slot4_a` / `slot0_b..slot4_b`
 * column names, migrating any single-row legacy schema in place without losing active desync state.
 */
function ensureCanonicalRoomDesyncTableSync(sql: SqlStorage): boolean {
  const cols = sql
    .exec<PragmaTableInfoRow>('PRAGMA table_info(room_desync)')
    .toArray();
  if (cols.length === 0) {
    return false;
  }
  if (cols.some((col) => col.name === 'slot0_a')) {
    return true;
  }
  const legacyRows = sql
    .exec<Record<string, SqlStorageValue>>('SELECT * FROM room_desync WHERE id = 1')
    .toArray();
  const legacy = legacyRows[0];
  sql.exec('DROP TABLE room_desync');
  sql.exec(CREATE_ROOM_DESYNC_SQL);

  if (legacy !== undefined && cols.length >= 18) {
    const readInt = (colIdx: number): number => {
      const colName = cols[colIdx]?.name;
      const val = colName !== undefined ? legacy[colName] : 0;
      return typeof val === 'number' ? val >>> 0 : 0;
    };
    const readSigned = (colIdx: number): number => {
      const colName = cols[colIdx]?.name;
      const val = colName !== undefined ? legacy[colName] : 0;
      return typeof val === 'number' ? val | 0 : 0;
    };
    const subCol = cols[5]?.name;
    const rawSub = subCol !== undefined ? legacy[subCol] : 'root';
    const subsystem = typeof rawSub === 'string' ? rawSub : 'root';

    sql.exec(
      `INSERT INTO room_desync (
         id, branch_id, tick, slot_a, slot_b, subsystem,
         slot0_a, slot1_a, slot2_a, slot3_a, slot4_a, root_a,
         slot0_b, slot1_b, slot2_b, slot3_b, slot4_b, root_b
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      readInt(1),
      readInt(2),
      readSigned(3),
      readSigned(4),
      subsystem,
      readInt(6),
      readInt(7),
      readInt(8),
      readInt(9),
      readInt(10),
      readInt(11),
      readInt(12),
      readInt(13),
      readInt(14),
      readInt(15),
      readInt(16),
      readInt(17),
    );
  }
  return true;
}

/**
 * Ensures pre-existing `room_meta` tables include waiting-room columns (`in_lobby`,
 * `lobby_ready_mask`, `lobby_launch_at_ms`) via idempotent `ALTER TABLE` migrations.
 */
export function ensureRoomMetaLobbyColumnsSync(sql: SqlStorage): void {
  const cols = sql
    .exec<PragmaTableInfoRow>('PRAGMA table_info(room_meta)')
    .toArray();
  if (cols.length === 0) {
    return;
  }
  const existing = new Set<string>();
  for (let i = 0; i < cols.length; i++) {
    const name = cols[i]?.name;
    if (name !== undefined) {
      existing.add(name);
    }
  }
  if (!existing.has('in_lobby')) {
    sql.exec('ALTER TABLE room_meta ADD COLUMN in_lobby INTEGER NOT NULL DEFAULT 0');
  }
  if (!existing.has('lobby_ready_mask')) {
    sql.exec(
      'ALTER TABLE room_meta ADD COLUMN lobby_ready_mask INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!existing.has('lobby_launch_at_ms')) {
    sql.exec(
      'ALTER TABLE room_meta ADD COLUMN lobby_launch_at_ms INTEGER NOT NULL DEFAULT 0',
    );
  }
}

/**
 * Lazy schema initializer called only on the first validated room creation write.
 */
export function ensureRoomSchema(sql: SqlStorage): void {
  ensureCanonicalRoomDesyncTableSync(sql);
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
      pending_commands_blob BLOB DEFAULT NULL,
      in_lobby INTEGER NOT NULL DEFAULT 0,
      lobby_ready_mask INTEGER NOT NULL DEFAULT 0,
      lobby_launch_at_ms INTEGER NOT NULL DEFAULT 0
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
    ${CREATE_ROOM_DESYNC_SQL}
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
  ensureRoomMetaLobbyColumnsSync(sql);
}

// --- Isolated `snapshots` Synchronous SqlStorage I/O ---

export function readMaxVerifiedSnapshotTickSync(
  sql: SqlStorage,
  branchId: number,
): number {
  const row = sql
    .exec<MaxTickSqlRow>(
      'SELECT MAX(tick) AS max_tick FROM snapshots WHERE branch_id = ? AND verified = 1',
      branchId >>> 0,
    )
    .toArray()[0];
  return (row?.max_tick ?? 0) >>> 0;
}

export function readVerifiedSnapshotTicksSync(sql: SqlStorage): number[] {
  const rows = sql
    .exec<SnapshotTickSqlRow>(
      'SELECT tick FROM snapshots WHERE verified = 1 ORDER BY tick ASC',
    )
    .toArray();
  return rows.map((r) => r.tick >>> 0);
}

export function readLatestVerifiedSnapshotSync(
  sql: SqlStorage,
  maxTick: number,
): RoomSnapshotRecord | null {
  const nearest = sql
    .exec<SnapshotSqlRow>(
      `SELECT tick, branch_id, root_hash, state_blob
       FROM snapshots
       WHERE tick <= ? AND verified = 1
       ORDER BY tick DESC
       LIMIT 1`,
      maxTick >>> 0,
    )
    .toArray()[0];
  if (nearest === undefined) {
    return null;
  }
  return {
    tick: nearest.tick >>> 0,
    branchId: nearest.branch_id >>> 0,
    rootHash: nearest.root_hash >>> 0,
    stateBlob: toUint8Array(nearest.state_blob),
  };
}

export function readSnapshotVerificationSync(
  sql: SqlStorage,
  branchId: number,
  tick: number,
): SnapshotVerificationRecord | null {
  const row = sql
    .exec<SnapshotVerificationSqlRow>(
      `SELECT uploader_slot, voter_mask, verified, root_hash
       FROM snapshots WHERE tick = ? AND branch_id = ?`,
      tick >>> 0,
      branchId >>> 0,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  return {
    uploaderSlot: row.uploader_slot,
    voterMask: row.voter_mask,
    verified: row.verified,
    rootHash: row.root_hash >>> 0,
  };
}

export function updateSnapshotVerificationSync(
  sql: SqlStorage,
  tick: number,
  voterMask: number,
  verified: number,
): void {
  sql.exec(
    'UPDATE snapshots SET voter_mask = ?, verified = ? WHERE tick = ?',
    voterMask,
    verified,
    tick >>> 0,
  );
}

export function promoteSoleSurvivorSnapshotsSync(
  sql: SqlStorage,
  connectedMask: number,
): void {
  sql.exec(
    'UPDATE snapshots SET verified = 1 WHERE verified = 0 AND (voter_mask & ?) != 0',
    connectedMask,
  );
}

export function upsertSnapshotSync(
  sql: SqlStorage,
  input: UpsertSnapshotInput,
): void {
  sql.exec(
    `INSERT OR REPLACE INTO snapshots (
       tick, branch_id, uploader_slot, voter_mask, verified, root_hash, state_blob
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.tick >>> 0,
    input.branchId >>> 0,
    input.uploaderSlot,
    input.voterMask,
    input.verified,
    input.rootHash >>> 0,
    input.stateBlob,
  );
}

export function deleteSnapshotAtTickSync(sql: SqlStorage, tick: number): void {
  sql.exec('DELETE FROM snapshots WHERE tick = ?', tick >>> 0);
}

export function truncateAndRebranchSnapshotsSync(
  sql: SqlStorage,
  targetTick: number,
  nextBranchId: number,
): void {
  const cleanTarget = targetTick >>> 0;
  sql.exec('DELETE FROM snapshots WHERE tick > ?', cleanTarget);
  sql.exec(
    'UPDATE snapshots SET branch_id = ? WHERE tick <= ?',
    nextBranchId >>> 0,
    cleanTarget,
  );
}

export function clearAllSnapshotsSync(sql: SqlStorage): void {
  sql.exec('DELETE FROM snapshots');
}

export function pruneSnapshotsSync(
  sql: SqlStorage,
  maxRetainedSnapshots: number = NET_TUNING.maxRetainedSnapshots,
): void {
  sql.exec(
    `DELETE FROM snapshots
     WHERE tick NOT IN (
       SELECT tick FROM snapshots
       ORDER BY tick DESC
       LIMIT ?
     )
     AND tick NOT IN (
       SELECT tick FROM safe_spots
     )`,
    maxRetainedSnapshots,
  );
}

// --- Isolated `room_desync` Synchronous SqlStorage I/O ---

export function readRoomDesyncSync(
  sql: SqlStorage,
  expectedBranchId: number,
): RoomDesyncRecord<DefaultDigestSlotLabel> | null;
export function readRoomDesyncSync<TSlotLabel extends string>(
  sql: SqlStorage,
  expectedBranchId: number,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): RoomDesyncRecord<TSlotLabel> | null;
export function readRoomDesyncSync(
  sql: SqlStorage,
  expectedBranchId: number,
  slotLabels: DigestSlotLabelsTuple<string> = DEFAULT_DIGEST_SLOT_LABELS,
): RoomDesyncRecord<string> | null {
  if (!ensureCanonicalRoomDesyncTableSync(sql)) {
    return null;
  }
  const desyncRow = sql
    .exec<DesyncSqlRow>(
      `SELECT branch_id, tick, slot_a, slot_b, subsystem,
              slot0_a, slot1_a, slot2_a, slot3_a, slot4_a, root_a,
              slot0_b, slot1_b, slot2_b, slot3_b, slot4_b, root_b
       FROM room_desync WHERE id = 1`,
    )
    .toArray()[0];
  if (
    desyncRow === undefined ||
    (desyncRow.branch_id >>> 0) !== (expectedBranchId >>> 0)
  ) {
    return null;
  }
  return {
    branchId: desyncRow.branch_id >>> 0,
    tick: desyncRow.tick >>> 0,
    slotA: desyncRow.slot_a,
    slotB: desyncRow.slot_b,
    subsystem: decodeStoredSubsystem(desyncRow.subsystem, slotLabels),
    hashesA: {
      root: desyncRow.root_a >>> 0,
      slots: [
        desyncRow.slot0_a >>> 0,
        desyncRow.slot1_a >>> 0,
        desyncRow.slot2_a >>> 0,
        desyncRow.slot3_a >>> 0,
        desyncRow.slot4_a >>> 0,
      ],
    },
    hashesB: {
      root: desyncRow.root_b >>> 0,
      slots: [
        desyncRow.slot0_b >>> 0,
        desyncRow.slot1_b >>> 0,
        desyncRow.slot2_b >>> 0,
        desyncRow.slot3_b >>> 0,
        desyncRow.slot4_b >>> 0,
      ],
    },
  };
}

export function upsertRoomDesyncSync<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  sql: SqlStorage,
  record: RoomDesyncRecord<TSlotLabel>,
): void {
  ensureCanonicalRoomDesyncTableSync(sql);
  sql.exec(
    `INSERT OR REPLACE INTO room_desync (
       id, branch_id, tick, slot_a, slot_b, subsystem,
       slot0_a, slot1_a, slot2_a, slot3_a, slot4_a, root_a,
       slot0_b, slot1_b, slot2_b, slot3_b, slot4_b, root_b
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.branchId >>> 0,
    record.tick >>> 0,
    record.slotA,
    record.slotB,
    record.subsystem,
    record.hashesA.slots[0] >>> 0,
    record.hashesA.slots[1] >>> 0,
    record.hashesA.slots[2] >>> 0,
    record.hashesA.slots[3] >>> 0,
    record.hashesA.slots[4] >>> 0,
    record.hashesA.root >>> 0,
    record.hashesB.slots[0] >>> 0,
    record.hashesB.slots[1] >>> 0,
    record.hashesB.slots[2] >>> 0,
    record.hashesB.slots[3] >>> 0,
    record.hashesB.slots[4] >>> 0,
    record.hashesB.root >>> 0,
  );
}

export function clearRoomDesyncSync(sql: SqlStorage): void {
  sql.exec('DELETE FROM room_desync');
}
