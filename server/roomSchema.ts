import type { RoomDesyncRecord } from '../src/game/net/protocol.ts';
import { SWARM_DIGEST_SLOT_LABELS } from '../src/game/sim/config.ts';
import {
  clearAllSnapshotsSync,
  clearRoomDesyncSync,
  deleteSnapshotAtTickSync,
  ensureRoomSchema,
  hasRoomMetaTable,
  promoteSoleSurvivorSnapshotsSync,
  pruneSnapshotsSync,
  readLatestVerifiedSnapshotSync,
  readMaxVerifiedSnapshotTickSync,
  readRoomDesyncSync as readEngineRoomDesyncSync,
  readSnapshotVerificationSync,
  readVerifiedSnapshotTicksSync,
  truncateAndRebranchSnapshotsSync,
  updateSnapshotVerificationSync,
  upsertRoomDesyncSync,
  upsertSnapshotSync,
} from './engine/roomSchema.ts';
import type {
  SnapshotVerificationRecord,
  UpsertSnapshotInput,
} from './engine/roomSchema.ts';

export {
  clearAllSnapshotsSync,
  clearRoomDesyncSync,
  deleteSnapshotAtTickSync,
  ensureRoomSchema,
  hasRoomMetaTable,
  promoteSoleSurvivorSnapshotsSync,
  pruneSnapshotsSync,
  readLatestVerifiedSnapshotSync,
  readMaxVerifiedSnapshotTickSync,
  readSnapshotVerificationSync,
  readVerifiedSnapshotTicksSync,
  truncateAndRebranchSnapshotsSync,
  updateSnapshotVerificationSync,
  upsertRoomDesyncSync,
  upsertSnapshotSync,
};
export type { SnapshotVerificationRecord, UpsertSnapshotInput };

export function readRoomDesyncSync(
  sql: SqlStorage,
  expectedBranchId: number,
): RoomDesyncRecord | null {
  return readEngineRoomDesyncSync(sql, expectedBranchId, SWARM_DIGEST_SLOT_LABELS);
}
