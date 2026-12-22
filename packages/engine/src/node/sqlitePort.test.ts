import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RoomSqlStore } from '../room/roomStore.ts';
import {
  createSqliteRoomPort,
  openNodeSqliteRoomPort,
} from './sqlitePort.ts';
import type { SyncSqliteDatabaseLike } from './sqlitePort.ts';

describe('NodeRoomServer SQLite port (node:sqlite DatabaseSync)', () => {
  it('supports atomic transactionSync rollback, nested SAVEPOINT rollback, RETURNING id, and Uint8Array BLOB round-trips', async () => {
    const managed = await openNodeSqliteRoomPort(':memory:');
    try {
      const store = new RoomSqlStore(managed.port);
      expect(store.hasRoomMetaTable()).toBe(false);

      store.transactionSync(() => {
        store.initRoomMeta({
          simVersion: '0.1.0-node',
          seed: 777,
          configBlob: new Uint8Array([20, 2, 0xaa]),
          paused: false,
          matchStatus: 0,
          inLobby: false,
        });
      });

      expect(store.hasRoomMetaTable()).toBe(true);
      expect(Array.from(store.readRoomMeta()?.configBlob ?? [])).toEqual([
        20, 2, 0xaa,
      ]);

      // Outer transaction rolls back completely on throw
      expect(() =>
        store.transactionSync(() => {
          store.insertTickCommandsAndClearPending(1, new Uint8Array([1, 2, 3]));
          throw new Error('simulated crash');
        }),
      ).toThrow('simulated crash');
      expect(store.readTickCommandCount()).toBe(0);

      // Nested SAVEPOINT rolls back only inner mutation while outer commits
      store.transactionSync(() => {
        store.insertTickCommandsAndClearPending(1, new Uint8Array([10, 20]));
        try {
          store.transactionSync(() => {
            store.insertTickCommandsAndClearPending(2, new Uint8Array([30, 40]));
            throw new Error('inner fail');
          });
        } catch {
          // Expected inner rollback
        }
      });
      expect(store.readTickCommandCount()).toBe(1);
      expect(store.readMaxCommandTick()).toBe(1);

      // RETURNING id works cleanly
      const spotId = store.insertSafeSpotAndPrune(0, 1, 'disconnect', 5_000);
      expect(spotId).toBe(1);
      expect(store.readSafeSpots()).toHaveLength(1);
    } finally {
      managed.close();
    }
  });

  it('does not leak txDepth when BEGIN IMMEDIATE throws on a busy database', () => {
    const executedSql: string[] = [];
    let failNextBegin = true;
    const fakeDb: SyncSqliteDatabaseLike = {
      exec(sql: string) {
        executedSql.push(sql);
        if (sql === 'BEGIN IMMEDIATE' && failNextBegin) {
          failNextBegin = false;
          throw new Error('SQLITE_BUSY');
        }
      },
      prepare() {
        return {
          all: () => [],
          get: () => undefined,
          run: () => undefined,
        };
      },
    };
    const port = createSqliteRoomPort(fakeDb);

    expect(() => port.transactionSync(() => 'never')).toThrow('SQLITE_BUSY');
    expect(port.transactionSync(() => 'ok')).toBe('ok');
    expect(executedSql).toEqual([
      'BEGIN IMMEDIATE',
      'BEGIN IMMEDIATE',
      'COMMIT',
    ]);
  });

  it('persists room state to a file-backed WAL SQLite DB and rehydrates cleanly after close/reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ironstep-node-sqlite-'));
    const dbPath = join(dir, 'room.sqlite');
    try {
      const first = await openNodeSqliteRoomPort(dbPath);
      try {
        const store1 = new RoomSqlStore(first.port);
        store1.transactionSync(() => {
          store1.initRoomMeta({
            simVersion: '0.2.0-wal',
            seed: 9001,
            configBlob: new Uint8Array([30, 4]),
            paused: true,
            matchStatus: 0,
            inLobby: true,
          });
        });
        store1.insertTickCommandsAndClearPending(5, new Uint8Array([9, 8, 7]));
      } finally {
        first.close();
      }

      const second = await openNodeSqliteRoomPort(dbPath);
      try {
        const store2 = new RoomSqlStore(second.port);
        expect(store2.hasRoomMetaTable()).toBe(true);
        const meta = store2.readRoomMeta();
        expect(meta?.simVersion).toBe('0.2.0-wal');
        expect(meta?.seed).toBe(9001);
        expect(Array.from(meta?.configBlob ?? [])).toEqual([30, 4]);
        expect(store2.readMaxCommandTick()).toBe(5);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
