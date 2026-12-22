import { RoomSqlStore as CoreRoomSqlStore } from '../room/roomStore.ts';
import type {
  InitRoomMetaInput,
  InsertPlayerInput,
  RewindCommitStoreInput,
  RoomResetStoreInput,
  StoredPlayerAuthRow,
  StoredRewindProposalRow,
  StoredRoomMeta,
  StoredSpectatorAuthRow,
  UpdateRoomMetaInput,
} from '../room/roomStore.ts';
import { createCloudflareSqlPort } from './cloudflareSqlPort.ts';

export type {
  InitRoomMetaInput,
  InsertPlayerInput,
  RewindCommitStoreInput,
  RoomResetStoreInput,
  StoredPlayerAuthRow,
  StoredRewindProposalRow,
  StoredRoomMeta,
  StoredSpectatorAuthRow,
  UpdateRoomMetaInput,
};

export class RoomSqlStore extends CoreRoomSqlStore {
  public constructor(
    sql: SqlStorage,
    transactionSyncFn?: <T>(fn: () => T) => T,
  ) {
    super(createCloudflareSqlPort(sql, transactionSyncFn));
  }
}
