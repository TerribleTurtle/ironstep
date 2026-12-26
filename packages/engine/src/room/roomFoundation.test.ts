import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIGEST_SLOT_LABELS,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  RoomLobbyController,
  RoomPeerRegistry,
  RoomSqlStore,
  computeDailyBilledRequests,
  ensureRoomSchema,
  formatUtcDay,
  isAllowedSecFetchSite,
  isJsonContentType,
  parseCatchupQueryParams,
  parseRoomApiRoute,
  readRoomDesyncSync,
  secondsUntilNextUtcDay,
  timingSafeEqualBytes,
  upsertRoomDesyncSync,
} from './index.ts';
import { validateJoinRequestHeaders } from './roomHttpCore.ts';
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
    expect(parseCatchupQueryParams('0', '42', 'lz4')).toEqual({
      fromTick: 42,
      snapshotCompression: 'lz4',
    });
    expect(parseCatchupQueryParams('1', null, 'lz4')).toEqual({
      ignoreSnapshots: true,
      snapshotCompression: 'lz4',
    });
    expect(parseCatchupQueryParams(null, null, 'none')).toEqual({});
    expect(parseCatchupQueryParams(null, null, 'gzip')).toEqual({});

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
      state: {
        initialized: true,
        branchId: 0,
        currentTick: 0,
        roomConfig: cfg,
        nowMs: () => 1000,
      },
      peers: {
        getConnectedPlayerMask: () => 0b01,
        getConnectedPlayerCount: () => 1,
        getDesignatedUploaderSlot: () => 1,
        sendBinary: () => {},
        broadcastBinary: (bytes) => broadcasts.push(bytes),
      },
      protocol: {
        encodeConfig: () => new Uint8Array([20, 2]),
        encodeServerErrorFrame: (code, msg) => encodeServerErrorFrame(code, msg),
        encodeServerLobbyStateFrame: (payload) =>
          encodeServerLobbyStateFrame(payload),
        encodeServerLobbyConfigFrame: () => new Uint8Array([0x21]),
        encodeServerPeerRosterFrame: (payload) =>
          encodeServerPeerRosterFrame(payload),
      },
      getPlayerCount: (c) => c.playerCount,
      assertValidRoomPlayerCount: (c) => c.playerCount,
      getLobbyPolicy: () => ({ kind: 'all_ready_auto', minPlayers: 1 }),
      getMaxClaimedPlayerSlot: () => 1,
      requirePlayerRole: () => true,
      encodePlayerDirectoryFrame: () =>
        encodeServerPlayerDirectoryFrame({
          branchId: 0,
          playerCount: 2,
          players: [],
          spectatorCount: 0,
        }),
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

  it('allows cross-site and same-site Sec-Fetch-Site on POST /join only when Origin explicitly matched allowedOrigins', () => {
    const relayOrigin = 'https://relay.example.com';
    const allowed = ['https://app.example.com', 'https://partner.other.net'];

    // 1. Explicit allowedOrigins match permits cross-site and same-site Sec-Fetch-Site
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: 'https://partner.other.net',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        allowed,
      ),
    ).toBeNull();
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: 'https://app.example.com',
          'Sec-Fetch-Site': 'same-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        allowed,
      ),
    ).toBeNull();

    // 2. Unlisted Origin still rejected with 403
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: 'https://evil.other.net',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        allowed,
      ),
    ).toEqual({ status: 403, error: 'Cross-origin join request rejected' });

    // 3. Absent Origin with allowedOrigins configured keeps strict Sec-Fetch-Site enforcement
    expect(
      validateJoinRequestHeaders(
        new Headers({
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        allowed,
      ),
    ).toEqual({ status: 403, error: 'Cross-site join request rejected' });
    expect(
      validateJoinRequestHeaders(
        new Headers({
          'Sec-Fetch-Site': 'same-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        allowed,
      ),
    ).toEqual({ status: 403, error: 'Cross-site join request rejected' });

    // 4. Default strict same-origin mode (allowedOrigins omitted or empty) still rejects cross-site / same-site
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: relayOrigin,
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
      ),
    ).toEqual({ status: 403, error: 'Cross-site join request rejected' });
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: relayOrigin,
          'Sec-Fetch-Site': 'same-site',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        [],
      ),
    ).toEqual({ status: 403, error: 'Cross-site join request rejected' });

    // 5. Garbage Sec-Fetch-Site value rejected even when Origin matched allowedOrigins
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: 'https://app.example.com',
          'Sec-Fetch-Site': 'unknown-token',
          'Content-Type': 'application/json',
        }),
        relayOrigin,
        allowed,
      ),
    ).toEqual({ status: 403, error: 'Cross-site join request rejected' });
  });

  it('wraps legacy room_desync migration in sql.transactionSync and caches verified ports in a WeakSet', () => {
    const { port, close } = createTestSqlitePort();
    try {
      port.execScript(`
        CREATE TABLE room_desync (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          branch_id INTEGER NOT NULL,
          tick INTEGER NOT NULL,
          slot_a INTEGER NOT NULL,
          slot_b INTEGER NOT NULL,
          subsystem TEXT NOT NULL,
          u_a INTEGER NOT NULL,
          b_a INTEGER NOT NULL,
          e_a INTEGER NOT NULL,
          r_a INTEGER NOT NULL,
          f_a INTEGER NOT NULL,
          root_a INTEGER NOT NULL,
          u_b INTEGER NOT NULL,
          b_b INTEGER NOT NULL,
          e_b INTEGER NOT NULL,
          r_b INTEGER NOT NULL,
          f_b INTEGER NOT NULL,
          root_b INTEGER NOT NULL
        );
      `);
      port.run(
        `INSERT INTO room_desync VALUES (1, 2, 75, 1, 2, 'slot2', 1, 2, 3, 4, 5, 6, 1, 2, 9, 4, 5, 7)`,
      );

      let failMigrationInsertOnce = true;
      let pragmaCalls = 0;
      const instrumentedPort: RoomSqlPort = {
        query(sql, ...bindings) {
          if (sql.includes('PRAGMA table_info(room_desync)')) {
            pragmaCalls += 1;
          }
          return port.query(sql, ...bindings);
        },
        queryOne: (sql, ...bindings) => port.queryOne(sql, ...bindings),
        run(sql, ...bindings) {
          if (failMigrationInsertOnce && sql.includes('INSERT INTO room_desync')) {
            failMigrationInsertOnce = false;
            throw new Error('simulated migration insert failure');
          }
          port.run(sql, ...bindings);
        },
        execScript: (sql) => port.execScript(sql),
        transactionSync: (fn) => port.transactionSync(fn),
      };

      // First migration throws mid-way -> transactionSync rolls back DROP TABLE so legacy row survives!
      expect(() =>
        readRoomDesyncSync(instrumentedPort, 2, DEFAULT_DIGEST_SLOT_LABELS),
      ).toThrow('simulated migration insert failure');
      expect(port.query('SELECT * FROM room_desync WHERE id = 1')).toHaveLength(1);

      // Retry succeeds, preserves active desync record, and caches instrumentedPort in WeakSet
      const migrated = readRoomDesyncSync(
        instrumentedPort,
        2,
        DEFAULT_DIGEST_SLOT_LABELS,
      );
      expect(migrated?.tick).toBe(75);
      expect(migrated?.hashesB.slots[2]).toBe(9);
      const pragmasAfterMigration = pragmaCalls;

      // Subsequent reads, upserts, and ensureRoomSchema hit WeakSet with 0 extra PRAGMA table_info(room_desync) queries
      expect(
        readRoomDesyncSync(instrumentedPort, 2, DEFAULT_DIGEST_SLOT_LABELS)?.tick,
      ).toBe(75);
      upsertRoomDesyncSync(instrumentedPort, {
        branchId: 2,
        tick: 90,
        slotA: 1,
        slotB: 2,
        subsystem: 'root',
        hashesA: { root: 10, slots: [1, 2, 3, 4, 5] },
        hashesB: { root: 20, slots: [1, 2, 3, 4, 5] },
      });
      ensureRoomSchema(instrumentedPort);
      expect(pragmaCalls).toBe(pragmasAfterMigration);
    } finally {
      close();
    }
  });

  it('tracks peer attachments, superseding, masks, uploader selection, spectator caps, and broadcasts in RoomPeerRegistry', () => {
    type FakePeer = { readonly id: string };
    const peer1: FakePeer = { id: 'p1' };
    const peer1Dup: FakePeer = { id: 'p1-dup' };
    const peer2: FakePeer = { id: 'p2' };
    const spec1: FakePeer = { id: 's1' };
    const openPeers = new Set<FakePeer>([peer1, peer2, spec1]);
    const hostAttachments = new Map<FakePeer, unknown>([
      [peer1, { slot: 1, playerUid: 'u1', role: 'host' }],
      [peer2, { slot: 2, playerUid: 'u2', role: 'guest' }],
      [spec1, { slot: 0, playerUid: 'us1', role: 'spectator' }],
    ]);
    const closed: Array<{ peer: FakePeer; code: number; reason: string }> = [];
    const sent: Array<{ peer: FakePeer; bytes: Uint8Array }> = [];

    const registry = new RoomPeerRegistry<FakePeer>(
      {
        getOpenPeers: () => Array.from(openPeers),
        readPeerAttachment: (p) => hostAttachments.get(p),
        writePeerAttachment: (p, att) => {
          if (att === null) hostAttachments.delete(p);
          else hostAttachments.set(p, att);
        },
        sendBinary: (peer, bytes) => {
          sent.push({ peer, bytes });
        },
        sendText: () => {},
        closePeer: (peer, code, reason) => {
          closed.push({ peer, code, reason });
          openPeers.delete(peer);
        },
      },
      4,
    );

    expect(registry.rehydrateFromHost()).toBe(0b11);
    expect(registry.getConnectedPlayerCount()).toBe(2);
    expect(registry.getDesignatedUploaderSlot()).toBe(1);
    expect(registry.getDesignatedUploaderSlot(peer1)).toBe(2);
    expect(registry.findOpenPeerBySlot(2)).toBe(peer2);
    expect(registry.findOpenPeerBySlot(0)).toBeNull();
    expect(registry.getConnectedSpectatorCount()).toBe(1);
    expect(
      registry.canAcceptSpectator(
        { slot: 0, playerUid: 'us2', role: 'spectator' },
        1,
      ),
    ).toBe(false);
    expect(
      registry.canAcceptSpectator(
        { slot: 0, playerUid: 'us1', role: 'spectator' },
        1,
      ),
    ).toBe(true);

    // Superseding u1 closes peer1 and records one-shot consumeSuperseded
    openPeers.add(peer1Dup);
    registry.attachPeer(peer1Dup, { slot: 1, playerUid: 'u1', role: 'host' });
    registry.supersedeExistingPeersForUid('u1', peer1Dup);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.peer).toBe(peer1);
    expect(registry.consumeSuperseded(peer1)).toBe(true);
    expect(registry.consumeSuperseded(peer1)).toBe(false);

    // Broadcast excludes specified peer
    registry.broadcastBinary(new Uint8Array([0x11]), peer2);
    expect(sent.map((entry) => entry.peer)).toEqual([spec1, peer1Dup]);
  });
});
