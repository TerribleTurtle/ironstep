import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIGEST_SLOT_LABELS,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  RoomLobbyController,
  RoomSqlStore,
  computeDailyBilledRequests,
  formatUtcDay,
  isAllowedSecFetchSite,
  isJsonContentType,
  parseCatchupQueryParams,
  parseRoomApiRoute,
  secondsUntilNextUtcDay,
  timingSafeEqualBytes,
} from './index.ts';
import type { RoomSqlPort, RoomSqlRow } from './sqlPort.ts';

const FOUNDATION_PROTOCOL = createLockstepProtocolCodec<BaseSimConfig, BaseSimCommand>({
  isValidMatchStatus: (raw): raw is number => raw === 0,
  encodeConfig: () => new Uint8Array([20, 2]),
  decodeConfig: () => ({ tickHz: 20 }),
  encodeCommandPacket: () => new Uint8Array(0),
  decodeCommandPacket: () => ({ branchId: 0, tick: 0, commands: [] }),
  encodeTickCommands: () => new Uint8Array([0]),
  decodeTickCommands: () => [],
});
const {
  encodeServerErrorFrame,
  encodeServerLobbyStateFrame,
  encodeServerPeerRosterFrame,
  encodeServerPlayerDirectoryFrame,
} = FOUNDATION_PROTOCOL;

function createTestSqlitePort(): { port: RoomSqlPort; close: () => void } {
  const db = new DatabaseSync(':memory:');
  let txDepth = 0;

  const normalizeBindings = (bindings: readonly unknown[]): (string | number | Uint8Array | null)[] =>
    bindings.map((val) => {
      if (
        val === null ||
        typeof val === 'string' ||
        typeof val === 'number' ||
        val instanceof Uint8Array
      ) {
        return val;
      }
      if (val instanceof ArrayBuffer) {
        return new Uint8Array(val);
      }
      throw new TypeError(`Unsupported SQL binding type: ${typeof val}`);
    });

  const toRow = (raw: unknown): RoomSqlRow => {
    if (typeof raw !== 'object' || raw === null) {
      throw new TypeError('Expected object row from node:sqlite');
    }
    const out: RoomSqlRow = {};
    for (const [k, v] of Object.entries(raw)) {
      if (
        v === null ||
        typeof v === 'string' ||
        typeof v === 'number' ||
        v instanceof Uint8Array ||
        v instanceof ArrayBuffer
      ) {
        out[k] = v;
      }
    }
    return out;
  };

  const port: RoomSqlPort = {
    query(sql, ...bindings) {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...normalizeBindings(bindings));
      return rows.map(toRow);
    },
    queryOne(sql, ...bindings) {
      const stmt = db.prepare(sql);
      const row = stmt.get(...normalizeBindings(bindings));
      if (row === undefined) {
        throw new Error(`Expected one row from SQL query: ${sql}`);
      }
      return toRow(row);
    },
    run(sql, ...bindings) {
      const stmt = db.prepare(sql);
      stmt.run(...normalizeBindings(bindings));
    },
    execScript(sql) {
      db.exec(sql);
    },
    transactionSync<T>(fn: () => T): T {
      const depth = txDepth++;
      const savepoint = `sp_${depth}`;
      db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
      try {
        const result = fn();
        db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err: unknown) {
        db.exec(
          depth === 0
            ? 'ROLLBACK'
            : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`,
        );
        throw err;
      } finally {
        txDepth--;
      }
    },
  };

  return {
    port,
    close: () => db.close(),
  };
}

describe('host-agnostic room foundation (packages/engine/src/room)', () => {
  it('compares byte slices in constant time without Cloudflare-only WebCrypto extensions', () => {
    const a = new Uint8Array([1, 2, 3, 4, 255]);
    const b = new Uint8Array([1, 2, 3, 4, 255]);
    const c = new Uint8Array([1, 2, 3, 4, 254]);
    const short = new Uint8Array([1, 2, 3]);

    expect(timingSafeEqualBytes(a, b)).toBe(true);
    expect(timingSafeEqualBytes(a, c)).toBe(false);
    expect(timingSafeEqualBytes(a, short)).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });

  it('parses room HTTP routes, catchup query params, CSRF headers, and UTC time helpers', () => {
    expect(parseRoomApiRoute('/api/rooms/abc-123/join')).toEqual({
      roomId: 'abc-123',
      action: 'join',
    });
    expect(parseRoomApiRoute('/api/rooms/ab/join')).toBeNull();
    expect(parseRoomApiRoute('/api/other/abc-123/join')).toBeNull();

    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/plain')).toBe(false);
    expect(isJsonContentType(null)).toBe(false);

    expect(isAllowedSecFetchSite(null)).toBe(true);
    expect(isAllowedSecFetchSite('same-origin')).toBe(true);
    expect(isAllowedSecFetchSite('none')).toBe(true);
    expect(isAllowedSecFetchSite('cross-site')).toBe(false);

    expect(parseCatchupQueryParams('1', '42')).toEqual({
      ignoreSnapshots: true,
      fromTick: 42,
    });
    expect(parseCatchupQueryParams('0', 'nope')).toEqual({});

    expect(formatUtcDay(Date.UTC(2026, 11, 22, 18, 0, 0))).toBe('2026-12-22');
    expect(secondsUntilNextUtcDay(Date.UTC(2026, 11, 22, 23, 59, 30))).toBe(30);
    expect(computeDailyBilledRequests(10, 41)).toBe(13);
  });

  it('persists room metadata, commands, snapshots, desyncs, and safe spots over RoomSqlPort', () => {
    const { port, close } = createTestSqlitePort();
    try {
      const store = new RoomSqlStore(port);
      expect(store.hasRoomMetaTable()).toBe(false);

      const cfgBlob = new Uint8Array([20, 2]);
      store.transactionSync(() => {
        store.initRoomMeta({
          simVersion: '0.1.0-room',
          seed: 4242,
          configBlob: cfgBlob,
          paused: false,
          matchStatus: 0,
          inLobby: true,
        });
      });

      expect(store.hasRoomMetaTable()).toBe(true);
      const meta = store.readRoomMeta();
      expect(meta?.simVersion).toBe('0.1.0-room');
      expect(meta?.seed).toBe(4242);
      expect(Array.from(meta?.configBlob ?? [])).toEqual([20, 2]);
      expect(meta?.inLobby).toBe(true);

      const tokenHash = new Uint8Array(32).fill(7);
      store.insertPlayer({
        slot: 1,
        playerUid: 'p1',
        role: 'host',
        tokenSha256: tokenHash,
        displayName: 'Host',
      });
      expect(store.getMaxClaimedPlayerSlot()).toBe(1);
      expect(store.readPlayerProfiles(2, 0b01)).toEqual([
        { slot: 1, role: 'host', displayName: 'Host', connected: true },
      ]);

      store.insertTickCommandsAndClearPending(1, new Uint8Array([9, 8]));
      expect(store.readTickCommandCount()).toBe(1);
      expect(store.readMaxCommandTick()).toBe(1);

      const safeSpotId = store.insertSafeSpotAndPrune(0, 1, 'disconnect', 1_000);
      expect(safeSpotId).toBeGreaterThan(0);
      expect(store.readSafeSpots()).toHaveLength(1);

      store.upsertSnapshot({
        tick: 1,
        branchId: 0,
        uploaderSlot: 1,
        voterMask: 0b11,
        verified: 1,
        rootHash: 0xdeadbeef,
        stateBlob: new Uint8Array([1, 2, 3, 4]),
      });
      expect(store.readVerifiedSnapshotTicks()).toEqual([1]);

      // Already-verified snapshot row on the same branch cannot be overwritten
      store.upsertSnapshot({
        tick: 1,
        branchId: 0,
        uploaderSlot: 1,
        voterMask: 0b11,
        verified: 1,
        rootHash: 0xdeadbeef,
        stateBlob: new Uint8Array([9, 9, 9, 9]),
      });
      expect(Array.from(store.readLatestVerifiedSnapshot(1)?.stateBlob ?? [])).toEqual([
        1, 2, 3, 4,
      ]);

      store.upsertRoomDesync({
        branchId: 0,
        tick: 1,
        slotA: 1,
        slotB: 2,
        subsystem: 'root',
        hashesA: { root: 1, slots: [1, 2, 3, 4, 5] },
        hashesB: { root: 9, slots: [1, 2, 3, 4, 5] },
      });
      expect(store.readRoomDesync(0, DEFAULT_DIGEST_SLOT_LABELS)?.slotB).toBe(2);

      // Rewind truncates future commands/snapshots and clears desync atomically
      store.transactionSync(() => {
        store.applyRewindCommit({
          nextBranchId: 1,
          targetTick: 0,
          paused: true,
          pausedBySlot: 1,
          matchStatus: 0,
        });
      });
      expect(store.readTickCommandCount()).toBe(0);
      expect(store.readVerifiedSnapshotTicks()).toEqual([]);
      expect(store.readRoomDesync(1, DEFAULT_DIGEST_SLOT_LABELS)).toBeNull();
    } finally {
      close();
    }
  });

  it('drives RoomLobbyController with opaque non-WebSocket peer handles', () => {
    type FakePeer = { readonly id: string };
    const peerA: FakePeer = { id: 'peer-a' };
    const broadcasts: Uint8Array[] = [];
    let launchedBy: number | null = null;
    const cfg = { tickHz: 20, playerCount: 2 };

    const lobby = new RoomLobbyController<typeof cfg, FakePeer>({
      isInitialized: () => true,
      getBranchId: () => 0,
      getCurrentTick: () => 0,
      getRoomConfig: () => cfg,
      getPlayerCount: (c) => c.playerCount,
      assertValidRoomPlayerCount: (c) => c.playerCount,
      getLobbyPolicy: () => ({ kind: 'all_ready_auto', minPlayers: 1 }),
      getMaxClaimedPlayerSlot: () => 1,
      getConnectedPlayerMask: () => 0b01,
      getConnectedPlayerCount: () => 1,
      getDesignatedUploaderSlot: () => 1,
      nowMs: () => 1000,
      requirePlayerRole: () => true,
      encodeConfig: () => new Uint8Array([20, 2]),
      encodeErrorFrame: (code, msg) => encodeServerErrorFrame(code, msg),
      encodeLobbyStateFrame: (payload) => encodeServerLobbyStateFrame(payload),
      encodeLobbyConfigFrame: () => new Uint8Array([0x21]),
      encodePeerRosterFrame: (payload) => encodeServerPeerRosterFrame(payload),
      encodePlayerDirectoryFrame: () =>
        encodeServerPlayerDirectoryFrame({
          branchId: 0,
          playerCount: 2,
          players: [],
          spectatorCount: 0,
        }),
      sendBinary: () => {},
      broadcastBinary: (bytes) => broadcasts.push(bytes),
      persistLobbyColumns: () => {},
      commitLobbyConfig: () => {},
      onMatchLaunch: (actorSlot) => {
        launchedBy = actorSlot;
      },
      onReturnToLobby: () => {},
    });

    lobby.hydrateFromMeta(true, 0, 0);
    lobby.handleReadyFrame(
      peerA,
      { slot: 1, playerUid: 'u1', role: 'host' },
      0,
      true,
    );
    expect(lobby.inLobby).toBe(false);
    expect(launchedBy).toBe(1);
    expect(broadcasts.length).toBe(0);
  });
});
