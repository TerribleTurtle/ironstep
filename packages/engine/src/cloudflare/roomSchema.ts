import { DEFAULT_DIGEST_SLOT_LABELS, NET_TUNING } from '../protocol/index.ts';
import type {
  DefaultDigestSlotLabel,
  DigestSlotLabelsTuple,
  RoomDesyncRecord,
  RoomSnapshotRecord,
} from '../protocol/index.ts';
import {
  clearAllSnapshotsSync as coreClearAllSnapshotsSync,
  clearRoomDesyncSync as coreClearRoomDesyncSync,
  deleteSnapshotAtTickSync as coreDeleteSnapshotAtTickSync,
  ensureRoomMetaLobbyColumnsSync as coreEnsureRoomMetaLobbyColumnsSync,
  ensureRoomSchema as coreEnsureRoomSchema,
  hasRoomMetaTable as coreHasRoomMetaTable,
  promoteSoleSurvivorSnapshotsSync as corePromoteSoleSurvivorSnapshotsSync,
  pruneSnapshotsSync as corePruneSnapshotsSync,
  readLatestVerifiedSnapshotSync as coreReadLatestVerifiedSnapshotSync,
  readMaxVerifiedSnapshotTickSync as coreReadMaxVerifiedSnapshotTickSync,
  readRoomDesyncSync as coreReadRoomDesyncSync,
  readSnapshotVerificationSync as coreReadSnapshotVerificationSync,
  readVerifiedSnapshotTicksSync as coreReadVerifiedSnapshotTicksSync,
  truncateAndRebranchSnapshotsSync as coreTruncateAndRebranchSnapshotsSync,
  updateSnapshotVerificationSync as coreUpdateSnapshotVerificationSync,
  upsertRoomDesyncSync as coreUpsertRoomDesyncSync,
  upsertSnapshotSync as coreUpsertSnapshotSync,
} from '../room/roomSchema.ts';
import type {
  SnapshotVerificationRecord,
  UpsertSnapshotInput,
} from '../room/roomSchema.ts';
import { createCloudflareSqlPort } from './cloudflareSqlPort.ts';

export type { SnapshotVerificationRecord, UpsertSnapshotInput };

export function hasRoomMetaTable(sql: SqlStorage): boolean {
  return coreHasRoomMetaTable(createCloudflareSqlPort(sql));
}

export function ensureRoomMetaLobbyColumnsSync(sql: SqlStorage): void {
  coreEnsureRoomMetaLobbyColumnsSync(createCloudflareSqlPort(sql));
}

export function ensureRoomSchema(sql: SqlStorage): void {
  coreEnsureRoomSchema(createCloudflareSqlPort(sql));
}

export function readMaxVerifiedSnapshotTickSync(
  sql: SqlStorage,
  branchId: number,
): number {
  return coreReadMaxVerifiedSnapshotTickSync(
    createCloudflareSqlPort(sql),
    branchId,
  );
}

export function readVerifiedSnapshotTicksSync(sql: SqlStorage): number[] {
  return coreReadVerifiedSnapshotTicksSync(createCloudflareSqlPort(sql));
}

export function readLatestVerifiedSnapshotSync(
  sql: SqlStorage,
  maxTick: number,
): RoomSnapshotRecord | null {
  return coreReadLatestVerifiedSnapshotSync(
    createCloudflareSqlPort(sql),
    maxTick,
  );
}

export function readSnapshotVerificationSync(
  sql: SqlStorage,
  branchId: number,
  tick: number,
): SnapshotVerificationRecord | null {
  return coreReadSnapshotVerificationSync(
    createCloudflareSqlPort(sql),
    branchId,
    tick,
  );
}

export function updateSnapshotVerificationSync(
  sql: SqlStorage,
  tick: number,
  voterMask: number,
  verified: number,
): void {
  coreUpdateSnapshotVerificationSync(
    createCloudflareSqlPort(sql),
    tick,
    voterMask,
    verified,
  );
}

export function promoteSoleSurvivorSnapshotsSync(
  sql: SqlStorage,
  connectedMask: number,
): void {
  corePromoteSoleSurvivorSnapshotsSync(
    createCloudflareSqlPort(sql),
    connectedMask,
  );
}

export function upsertSnapshotSync(
  sql: SqlStorage,
  input: UpsertSnapshotInput,
): void {
  coreUpsertSnapshotSync(createCloudflareSqlPort(sql), input);
}

export function deleteSnapshotAtTickSync(sql: SqlStorage, tick: number): void {
  coreDeleteSnapshotAtTickSync(createCloudflareSqlPort(sql), tick);
}

export function truncateAndRebranchSnapshotsSync(
  sql: SqlStorage,
  targetTick: number,
  nextBranchId: number,
): void {
  coreTruncateAndRebranchSnapshotsSync(
    createCloudflareSqlPort(sql),
    targetTick,
    nextBranchId,
  );
}

export function clearAllSnapshotsSync(sql: SqlStorage): void {
  coreClearAllSnapshotsSync(createCloudflareSqlPort(sql));
}

export function pruneSnapshotsSync(
  sql: SqlStorage,
  maxRetainedSnapshots: number = NET_TUNING.maxRetainedSnapshots,
): void {
  corePruneSnapshotsSync(createCloudflareSqlPort(sql), maxRetainedSnapshots);
}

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
  return coreReadRoomDesyncSync(
    createCloudflareSqlPort(sql),
    expectedBranchId,
    slotLabels,
  );
}

export function upsertRoomDesyncSync<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  sql: SqlStorage,
  record: RoomDesyncRecord<TSlotLabel>,
): void {
  coreUpsertRoomDesyncSync(createCloudflareSqlPort(sql), record);
}

export function clearRoomDesyncSync(sql: SqlStorage): void {
  coreClearRoomDesyncSync(createCloudflareSqlPort(sql));
}
