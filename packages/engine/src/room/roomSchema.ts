import {
  DEFAULT_DIGEST_SLOT_LABELS,
  NET_TUNING,
  SNAPSHOT_SHA256_BYTES,
  sha256Bytes,
} from '../protocol/index.ts';
import type {
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  DigestSubsystemName,
  RoomDesyncRecord,
  RoomSnapshotRecord,
} from '../protocol/index.ts';
import {
  readSqlBlob,
  readSqlNullableBlob,
  readSqlNullableNumber,
  readSqlNumber,
  readSqlString,
} from './sqlPort.ts';
import type { RoomSqlPort } from './sqlPort.ts';

export interface SnapshotVerificationRecord {
  readonly uploaderSlot: number;
  readonly voterMask: number;
  readonly verified: number;
  readonly rootHash: number;
  readonly blobSha256: Uint8Array;
}

export interface UpsertSnapshotInput {
  readonly tick: number;
  readonly branchId: number;
  readonly uploaderSlot: number;
  readonly voterMask: number;
  readonly verified: number;
  readonly rootHash: number;
  readonly stateBlob: Uint8Array;
  readonly blobSha256?: Uint8Array;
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
 * Read-only probe against `sqlite_master` so hibernated or restarted rooms rehydrate
 * on wake while unopened/invalid room probes create zero SQLite tables.
 */
export function hasRoomMetaTable(sql: RoomSqlPort): boolean {
  const row = sql.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_meta' LIMIT 1",
  )[0];
  return row !== undefined;
}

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

const verifiedCanonicalDesyncTablePorts = new WeakSet<RoomSqlPort>();

/**
 * Ensures an existing `room_desync` table uses canonical `slot0_a..slot4_a` / `slot0_b..slot4_b`
 * column names, migrating any single-row legacy schema atomically in place without losing active desync state.
 */
function ensureCanonicalRoomDesyncTableSync(sql: RoomSqlPort): boolean {
  if (verifiedCanonicalDesyncTablePorts.has(sql)) {
    return true;
  }
  const cols = sql.query('PRAGMA table_info(room_desync)');
  if (cols.length === 0) {
    return false;
  }
  const colNames: string[] = [];
  for (let i = 0; i < cols.length; i++) {
    const colRow = cols[i];
    if (colRow !== undefined && typeof colRow['name'] === 'string') {
      colNames.push(colRow['name']);
    }
  }
  if (colNames.includes('slot0_a')) {
    verifiedCanonicalDesyncTablePorts.add(sql);
    return true;
  }
  sql.transactionSync(() => {
    const legacyRows = sql.query('SELECT * FROM room_desync WHERE id = 1');
    const legacy = legacyRows[0];
    sql.run('DROP TABLE room_desync');
    sql.execScript(CREATE_ROOM_DESYNC_SQL);

    if (legacy !== undefined && colNames.length >= 18) {
      const readInt = (colIdx: number): number => {
        const colName = colNames[colIdx];
        const val = colName !== undefined ? legacy[colName] : 0;
        return typeof val === 'number' ? val >>> 0 : 0;
      };
      const readSigned = (colIdx: number): number => {
        const colName = colNames[colIdx];
        const val = colName !== undefined ? legacy[colName] : 0;
        return typeof val === 'number' ? val | 0 : 0;
      };
      const subCol = colNames[5];
      const rawSub = subCol !== undefined ? legacy[subCol] : 'root';
      const subsystem = typeof rawSub === 'string' ? rawSub : 'root';

      sql.run(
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
  });
  verifiedCanonicalDesyncTablePorts.add(sql);
  return true;
}

/**
 * Ensures pre-existing `room_meta` tables include waiting-room columns (`in_lobby`,
 * `lobby_ready_mask`, `lobby_launch_at_ms`) via idempotent `ALTER TABLE` migrations.
 */
export function ensureRoomMetaLobbyColumnsSync(sql: RoomSqlPort): void {
  const cols = sql.query('PRAGMA table_info(room_meta)');
  if (cols.length === 0) {
    return;
  }
  const existing = new Set<string>();
  for (let i = 0; i < cols.length; i++) {
    const colRow = cols[i];
    if (colRow !== undefined && typeof colRow['name'] === 'string') {
      existing.add(colRow['name']);
    }
  }
  if (!existing.has('in_lobby')) {
    sql.run('ALTER TABLE room_meta ADD COLUMN in_lobby INTEGER NOT NULL DEFAULT 0');
  }
  if (!existing.has('lobby_ready_mask')) {
    sql.run(
      'ALTER TABLE room_meta ADD COLUMN lobby_ready_mask INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!existing.has('lobby_launch_at_ms')) {
    sql.run(
      'ALTER TABLE room_meta ADD COLUMN lobby_launch_at_ms INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!existing.has('tick_dirty')) {
    sql.run(
      'ALTER TABLE room_meta ADD COLUMN tick_dirty INTEGER NOT NULL DEFAULT 0',
    );
  }
}

const verifiedSnapshotsSha256ColumnPorts = new WeakSet<RoomSqlPort>();

/**
 * Ensures pre-existing `snapshots` tables include the 32-byte `blob_sha256` column,
 * backfilling digests for any legacy rows in place (cached per `RoomSqlPort`).
 */
function ensureSnapshotsBlobSha256ColumnSync(sql: RoomSqlPort): boolean {
  if (verifiedSnapshotsSha256ColumnPorts.has(sql)) {
    return true;
  }
  const cols = sql.query('PRAGMA table_info(snapshots)');
  if (cols.length === 0) {
    return false;
  }
  for (let i = 0; i < cols.length; i++) {
    const colRow = cols[i];
    if (colRow !== undefined && colRow['name'] === 'blob_sha256') {
      verifiedSnapshotsSha256ColumnPorts.add(sql);
      return true;
    }
  }
  sql.run('ALTER TABLE snapshots ADD COLUMN blob_sha256 BLOB DEFAULT NULL');
  const legacyRows = sql.query(
    'SELECT tick, state_blob FROM snapshots WHERE blob_sha256 IS NULL',
  );
  for (let i = 0; i < legacyRows.length; i++) {
    const row = legacyRows[i];
    if (row === undefined) continue;
    const tick = readSqlNumber(row, 'tick') >>> 0;
    const blob = readSqlBlob(row, 'state_blob');
    sql.run(
      'UPDATE snapshots SET blob_sha256 = ? WHERE tick = ?',
      sha256Bytes(blob),
      tick,
    );
  }
  verifiedSnapshotsSha256ColumnPorts.add(sql);
  return true;
}

/**
 * Lazy schema initializer called only on the first validated room creation write.
 */
export function ensureRoomSchema(sql: RoomSqlPort): void {
  ensureCanonicalRoomDesyncTableSync(sql);
  sql.execScript(`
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
      lobby_launch_at_ms INTEGER NOT NULL DEFAULT 0,
      tick_dirty INTEGER NOT NULL DEFAULT 0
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
      blob_sha256 BLOB NOT NULL,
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
  verifiedCanonicalDesyncTablePorts.add(sql);
  ensureRoomMetaLobbyColumnsSync(sql);
  ensureSnapshotsBlobSha256ColumnSync(sql);
}

// --- Isolated `snapshots` Synchronous RoomSqlPort I/O ---

export function readMaxVerifiedSnapshotTickSync(
  sql: RoomSqlPort,
  branchId: number,
): number {
  const row = sql.query(
    'SELECT MAX(tick) AS max_tick FROM snapshots WHERE branch_id = ? AND verified = 1',
    branchId >>> 0,
  )[0];
  if (row === undefined) {
    return 0;
  }
  return (readSqlNullableNumber(row, 'max_tick') ?? 0) >>> 0;
}

export function readVerifiedSnapshotTicksSync(sql: RoomSqlPort): number[] {
  const rows = sql.query(
    'SELECT tick FROM snapshots WHERE verified = 1 ORDER BY tick ASC',
  );
  return rows.map((r) => readSqlNumber(r, 'tick') >>> 0);
}

export function readLatestVerifiedSnapshotSync(
  sql: RoomSqlPort,
  maxTick: number,
): RoomSnapshotRecord | null {
  const nearest = sql.query(
    `SELECT tick, branch_id, root_hash, state_blob
     FROM snapshots
     WHERE tick <= ? AND verified = 1
     ORDER BY tick DESC
     LIMIT 1`,
    maxTick >>> 0,
  )[0];
  if (nearest === undefined) {
    return null;
  }
  return {
    tick: readSqlNumber(nearest, 'tick') >>> 0,
    branchId: readSqlNumber(nearest, 'branch_id') >>> 0,
    rootHash: readSqlNumber(nearest, 'root_hash') >>> 0,
    stateBlob: readSqlBlob(nearest, 'state_blob'),
  };
}

export function readSnapshotVerificationSync(
  sql: RoomSqlPort,
  branchId: number,
  tick: number,
): SnapshotVerificationRecord | null {
  if (!ensureSnapshotsBlobSha256ColumnSync(sql)) {
    return null;
  }
  const row = sql.query(
    `SELECT uploader_slot, voter_mask, verified, root_hash, blob_sha256, state_blob
     FROM snapshots WHERE tick = ? AND branch_id = ?`,
    tick >>> 0,
    branchId >>> 0,
  )[0];
  if (row === undefined) {
    return null;
  }
  const storedDigest = readSqlNullableBlob(row, 'blob_sha256');
  return {
    uploaderSlot: readSqlNumber(row, 'uploader_slot'),
    voterMask: readSqlNumber(row, 'voter_mask'),
    verified: readSqlNumber(row, 'verified'),
    rootHash: readSqlNumber(row, 'root_hash') >>> 0,
    blobSha256:
      storedDigest !== null && storedDigest.byteLength === SNAPSHOT_SHA256_BYTES
        ? storedDigest
        : sha256Bytes(readSqlBlob(row, 'state_blob')),
  };
}

export function updateSnapshotVerificationSync(
  sql: RoomSqlPort,
  tick: number,
  voterMask: number,
  verified: number,
): void {
  sql.run(
    'UPDATE snapshots SET voter_mask = ?, verified = ? WHERE tick = ?',
    voterMask,
    verified,
    tick >>> 0,
  );
}

export function promoteSoleSurvivorSnapshotsSync(
  sql: RoomSqlPort,
  connectedMask: number,
): void {
  sql.run(
    'UPDATE snapshots SET verified = 1 WHERE verified = 0 AND (voter_mask & ?) != 0',
    connectedMask,
  );
}

export function upsertSnapshotSync(
  sql: RoomSqlPort,
  input: UpsertSnapshotInput,
): void {
  ensureSnapshotsBlobSha256ColumnSync(sql);
  const blobSha256 = input.blobSha256 ?? sha256Bytes(input.stateBlob);
  if (blobSha256.byteLength !== SNAPSHOT_SHA256_BYTES) {
    throw new RangeError(
      `Invalid snapshot blobSha256 byteLength: ${blobSha256.byteLength}`,
    );
  }
  sql.run(
    `INSERT INTO snapshots (
       tick, branch_id, uploader_slot, voter_mask, verified, root_hash, blob_sha256, state_blob
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tick) DO UPDATE SET
       branch_id = excluded.branch_id,
       uploader_slot = excluded.uploader_slot,
       voter_mask = excluded.voter_mask,
       verified = excluded.verified,
       root_hash = excluded.root_hash,
       blob_sha256 = excluded.blob_sha256,
       state_blob = excluded.state_blob
     WHERE snapshots.verified = 0 OR snapshots.branch_id != excluded.branch_id`,
    input.tick >>> 0,
    input.branchId >>> 0,
    input.uploaderSlot,
    input.voterMask,
    input.verified,
    input.rootHash >>> 0,
    blobSha256,
    input.stateBlob,
  );
}

export function deleteSnapshotAtTickSync(sql: RoomSqlPort, tick: number): void {
  sql.run('DELETE FROM snapshots WHERE tick = ? AND verified = 0', tick >>> 0);
}

export function truncateAndRebranchSnapshotsSync(
  sql: RoomSqlPort,
  targetTick: number,
  nextBranchId: number,
): void {
  const cleanTarget = targetTick >>> 0;
  sql.run('DELETE FROM snapshots WHERE tick > ?', cleanTarget);
  sql.run(
    'UPDATE snapshots SET branch_id = ? WHERE tick <= ?',
    nextBranchId >>> 0,
    cleanTarget,
  );
}

export function clearAllSnapshotsSync(sql: RoomSqlPort): void {
  sql.run('DELETE FROM snapshots');
}

export function pruneSnapshotsSync(
  sql: RoomSqlPort,
  maxRetainedSnapshots: number = NET_TUNING.maxRetainedSnapshots,
  maxPendingSnapshots = 2,
): void {
  sql.run(
    `DELETE FROM snapshots
     WHERE verified = 1
       AND tick NOT IN (
         SELECT tick FROM snapshots
         WHERE verified = 1
         ORDER BY tick DESC
         LIMIT ?
       )
       AND tick NOT IN (
         SELECT tick FROM safe_spots
       )`,
    maxRetainedSnapshots,
  );
  sql.run(
    `DELETE FROM snapshots
     WHERE verified = 0
       AND tick NOT IN (
         SELECT tick FROM snapshots
         WHERE verified = 0
         ORDER BY tick DESC
         LIMIT ?
       )
       AND tick NOT IN (
         SELECT tick FROM safe_spots
       )`,
    maxPendingSnapshots,
  );
}

// --- Isolated `room_desync` Synchronous RoomSqlPort I/O ---

export function readRoomDesyncSync(
  sql: RoomSqlPort,
  expectedBranchId: number,
): RoomDesyncRecord<DefaultDigestSlotLabel> | null;
export function readRoomDesyncSync<TSlotLabel extends string>(
  sql: RoomSqlPort,
  expectedBranchId: number,
  slotLabels: DigestSlotLabelsTuple<TSlotLabel>,
): RoomDesyncRecord<TSlotLabel> | null;
export function readRoomDesyncSync(
  sql: RoomSqlPort,
  expectedBranchId: number,
  slotLabels: DigestSlotLabelsTuple<string> = DEFAULT_DIGEST_SLOT_LABELS,
): RoomDesyncRecord<string> | null {
  if (!ensureCanonicalRoomDesyncTableSync(sql)) {
    return null;
  }
  const desyncRow = sql.query(
    `SELECT branch_id, tick, slot_a, slot_b, subsystem,
            slot0_a, slot1_a, slot2_a, slot3_a, slot4_a, root_a,
            slot0_b, slot1_b, slot2_b, slot3_b, slot4_b, root_b
     FROM room_desync WHERE id = 1`,
  )[0];
  if (desyncRow === undefined) {
    return null;
  }
  const rowBranchId = readSqlNumber(desyncRow, 'branch_id') >>> 0;
  if (rowBranchId !== (expectedBranchId >>> 0)) {
    return null;
  }
  return {
    branchId: rowBranchId,
    tick: readSqlNumber(desyncRow, 'tick') >>> 0,
    slotA: readSqlNumber(desyncRow, 'slot_a'),
    slotB: readSqlNumber(desyncRow, 'slot_b'),
    subsystem: decodeStoredSubsystem(
      readSqlString(desyncRow, 'subsystem'),
      slotLabels,
    ),
    hashesA: {
      root: readSqlNumber(desyncRow, 'root_a') >>> 0,
      slots: [
        readSqlNumber(desyncRow, 'slot0_a') >>> 0,
        readSqlNumber(desyncRow, 'slot1_a') >>> 0,
        readSqlNumber(desyncRow, 'slot2_a') >>> 0,
        readSqlNumber(desyncRow, 'slot3_a') >>> 0,
        readSqlNumber(desyncRow, 'slot4_a') >>> 0,
      ],
    },
    hashesB: {
      root: readSqlNumber(desyncRow, 'root_b') >>> 0,
      slots: [
        readSqlNumber(desyncRow, 'slot0_b') >>> 0,
        readSqlNumber(desyncRow, 'slot1_b') >>> 0,
        readSqlNumber(desyncRow, 'slot2_b') >>> 0,
        readSqlNumber(desyncRow, 'slot3_b') >>> 0,
        readSqlNumber(desyncRow, 'slot4_b') >>> 0,
      ],
    },
  };
}

export function upsertRoomDesyncSync<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  sql: RoomSqlPort,
  record: RoomDesyncRecord<TSlotLabel>,
): void {
  ensureCanonicalRoomDesyncTableSync(sql);
  sql.run(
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

export function clearRoomDesyncSync(sql: RoomSqlPort): void {
  sql.run('DELETE FROM room_desync');
}
