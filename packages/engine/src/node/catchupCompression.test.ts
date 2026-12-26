import { describe, expect, it } from 'vitest';
import {
  ARENA_CMD_IMPULSE,
  ARENA_CMD_TOGGLE_WALL,
  ARENA_PROTOCOL,
  BenchmarkArenaSim,
  VirtualClockScheduler,
  createArenaClientAdapter,
  createArenaServerAdapter,
  flushAsync,
  parseArenaJoinRequest,
} from '../../benchmarks/chaosHarness.ts';
import type {
  ArenaCmd,
  ArenaConfig,
  ArenaDigestSlotLabel,
  ArenaJoinRequest,
  ArenaMatchStatus,
} from '../../benchmarks/chaosHarness.ts';
import { LockstepClient } from '../net/index.ts';
import type { RoomSocketConnection, RoomSocketHandlers } from '../net/index.ts';
import {
  SNAPSHOT_MODE_INLINE_LZ4,
  SNAPSHOT_MODE_INLINE_RAW,
  sha256Bytes,
} from '../protocol/index.ts';
import type { CatchupSnapshotCompression } from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/index.ts';
import { digestsEqual } from '../sim/index.ts';
import {
  NodeRoomServer,
  createInMemoryPeerPair,
  openNodeSqliteRoomPort,
} from './index.ts';

function readCatchupSnapshotMode(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const verLen = view.getUint16(6, true);
  return bytes[8 + verLen + 14] ?? -1;
}

function createDirectOpenSocketFn(
  server: NodeRoomServer<
    ArenaConfig,
    ArenaCmd,
    ArenaJoinRequest,
    ArenaDigestSlotLabel,
    ArenaMatchStatus
  >,
  baseOrigin: string,
) {
  return (
    url: string,
    protocols: readonly string[],
    handlers: RoomSocketHandlers,
  ): RoomSocketConnection => {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/');
    const roomId = parts[3] ?? '';
    const pair = createInMemoryPeerPair();
    const clientConn = pair.connectClient({
      onOpen: () => handlers.onOpen(),
      onMessage: (data) => handlers.onMessage(data),
      onClose: (code, reason) => handlers.onClose(code, reason),
      onError: (msg) => handlers.onError(msg),
    });

    void server.attachWebSocket(roomId, pair.serverSocket, {
      protocolHeader: protocols.join(', '),
      originHeader: baseOrigin,
      expectedOrigin: baseOrigin,
      remoteIp: '127.0.0.1',
    });

    return clientConn;
  };
}

describe('opt-in server-to-client catch-up snapshot compression & compatibility', () => {
  it('keeps stored snapshots & snapshotSha256 consensus raw, preserves raw responses for older clients, compresses opt-in LZ4 catch-up responses, and handles older servers', async () => {
    const baseOrigin = 'http://compress.local';
    const roomId = 'catchup-lz4-compat';
    const seed = 0x51a72026;
    const cfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 4,
      entityCount: 128,
      gridWidth: 128,
      gridHeight: 128,
      enableSpatial: true,
    };

    const clock = new VirtualClockScheduler();
    const managedSql = await openNodeSqliteRoomPort(':memory:');
    const server = new NodeRoomServer({
      adapter: createArenaServerAdapter(cfg, () => clock.now()),
      openRoomSql: () => managedSql.port,
      parseJoinRequest: parseArenaJoinRequest,
      allowedOrigins: [baseOrigin],
      nowMs: () => clock.now(),
      setTimer: (cb, delayMs) => clock.setTimer(cb, delayMs),
      clearTimer: (handle) => clock.clearTimer(handle),
    });

    const disposables: Array<() => void> = [];

    const connectClient = async (opts: {
      readonly displayName: string;
      readonly catchupSnapshotCompression?: CatchupSnapshotCompression;
      readonly stripCompressionQuery?: boolean;
      readonly onCatchupResponse?: (url: string, bytes: Uint8Array) => void;
    }) => {
      const sim = new BenchmarkArenaSim();
      const errors: string[] = [];
      let clientRef: LockstepClient<
        ArenaConfig,
        ArenaCmd,
        ArenaJoinRequest,
        ArenaDigestSlotLabel,
        ArenaMatchStatus
      > | null = null;

      const host = new DirectSimHost(sim, {
        scheduler: clock,
        tickHz: cfg.tickHz,
        onConfirmedTick: (ev) => {
          const status = host.getFrontFrame()?.meta.hud ?? 0;
          clientRef?.notifyConfirmedTick(
            ev.sessionId,
            ev.tick,
            ev.branchId,
            ev.hashes,
            status,
          );
        },
        onFrame: (frame, tel) => {
          clientRef?.notifySimFrame(
            tel.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            frame.meta.hud ?? 0,
          );
        },
        onError: (msg) => {
          errors.push(`host:${msg}`);
          clientRef?.notifySimError(msg);
        },
      });

      const client = new LockstepClient<
        ArenaConfig,
        ArenaCmd,
        ArenaJoinRequest,
        ArenaDigestSlotLabel,
        ArenaMatchStatus
      >(host, createArenaClientAdapter(cfg), {
        baseOrigin,
        syncMode: 'lockstep',
        ...(opts.catchupSnapshotCompression !== undefined
          ? { catchupSnapshotCompression: opts.catchupSnapshotCompression }
          : {}),
        snapshotUploadIntervalTicks: 20,
        heartbeatIntervalTicks: 10,
        autoUploadSnapshots: true,
        createTabChannel: () => null,
        tabProbeTimeoutMs: 0,
        now: () => clock.now(),
        scheduleInterval: (cb, ms) => clock.scheduleInterval(cb, ms),
        scheduleTimeout: (cb, ms) => clock.scheduleTimeout(cb, ms),
        fetchFn: async (input, init) => {
          let reqUrl = input;
          if (opts.stripCompressionQuery === true) {
            const stripped = new URL(input);
            stripped.searchParams.delete('snapshotCompression');
            reqUrl = stripped.toString();
          }
          const res = await server.handleFetch(new Request(reqUrl, init), '127.0.0.1');
          if (new URL(input).pathname.endsWith('/catchup') && res.ok) {
            const rawBuf = new Uint8Array(await res.arrayBuffer());
            opts.onCatchupResponse?.(input, rawBuf);
            return new Response(rawBuf, {
              status: res.status,
              headers: res.headers,
            });
          }
          return res;
        },
        openSocketFn: createDirectOpenSocketFn(server, baseOrigin),
        onError: (msg) => {
          errors.push(`client:${msg}`);
        },
      });
      clientRef = client;
      disposables.push(() => {
        client.dispose();
        host.dispose();
      });

      await client.connect(roomId, {
        seed,
        playerCount: cfg.playerCount,
        tickHz: cfg.tickHz,
        entityCount: cfg.entityCount,
        gridWidth: cfg.gridWidth,
        gridHeight: cfg.gridHeight,
        enableSpatial: cfg.enableSpatial,
        displayName: opts.displayName,
      });
      await flushAsync(2);
      await clock.advanceByAsync(200, 20);
      return { sim, host, client, errors };
    };

    try {
      // 1. Two baseline (default raw) clients play long enough to reach raw snapshotSha256 consensus
      const p1 = await connectClient({ displayName: 'HostRaw' });
      const p2 = await connectClient({ displayName: 'GuestRaw' });

      for (let i = 0; i < 15; i += 1) {
        const actor = i % 2 === 0 ? p1 : p2;
        actor.client.sendCommands([
          i % 5 === 0
            ? {
                tick: 0,
                seq: 0,
                playerId: actor.client.getState().slot,
                kind: ARENA_CMD_TOGGLE_WALL,
                argA: 10 + i * 3,
                argB: 15 + i * 2,
              }
            : {
                tick: 0,
                seq: 0,
                playerId: actor.client.getState().slot,
                kind: ARENA_CMD_IMPULSE,
                argA: 12,
                argB: -9,
              },
        ]);
        await clock.advanceByAsync(200, 20);
      }

      // Verify stored snapshots in SQLite remain raw uncompressed bytes with raw SHA-256
      const storedRow = managedSql.port.queryOne(
        'SELECT tick, state_blob, verified FROM snapshots WHERE verified = 1 ORDER BY tick DESC LIMIT 1',
      );
      expect(storedRow).not.toBeNull();
      const storedBlob = storedRow?.['state_blob'];
      expect(storedBlob).toBeInstanceOf(Uint8Array);
      const expectedRawSnapLen = 48 + cfg.entityCount * 16 + cfg.gridWidth * cfg.gridHeight;
      if (storedBlob instanceof Uint8Array) {
        expect(storedBlob.byteLength).toBe(expectedRawSnapLen);
        expect(sha256Bytes(storedBlob).byteLength).toBe(32);
      }

      // 2. Older client (no query param) and unknown query param MUST receive SNAPSHOT_MODE_INLINE_RAW
      const rawRes = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/${roomId}/catchup`),
        '127.0.0.1',
      );
      expect(rawRes.status).toBe(200);
      const rawCatchupBytes = new Uint8Array(await rawRes.arrayBuffer());
      expect(readCatchupSnapshotMode(rawCatchupBytes)).toBe(SNAPSHOT_MODE_INLINE_RAW);

      const unknownCompRes = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/${roomId}/catchup?snapshotCompression=zstd`),
        '127.0.0.1',
      );
      expect(unknownCompRes.status).toBe(200);
      const unknownCompBytes = new Uint8Array(await unknownCompRes.arrayBuffer());
      expect(readCatchupSnapshotMode(unknownCompBytes)).toBe(SNAPSHOT_MODE_INLINE_RAW);
      expect(unknownCompBytes).toEqual(rawCatchupBytes);

      // 3. Opt-in LZ4 late-joining client requests ?snapshotCompression=lz4, receives smaller SNAPSHOT_MODE_INLINE_LZ4, and hydrates bit-exact
      const seenLz4: Array<{ readonly url: string; readonly bytes: Uint8Array }> = [];
      const p3 = await connectClient({
        displayName: 'LateLz4',
        catchupSnapshotCompression: 'lz4',
        onCatchupResponse: (url, bytes) => {
          seenLz4.push({ url, bytes });
        },
      });

      expect(seenLz4).toHaveLength(1);
      const lz4Entry = seenLz4[0];
      expect(lz4Entry).toBeDefined();
      if (lz4Entry !== undefined) {
        expect(lz4Entry.url).toContain('snapshotCompression=lz4');
        expect(readCatchupSnapshotMode(lz4Entry.bytes)).toBe(SNAPSHOT_MODE_INLINE_LZ4);
        expect(lz4Entry.bytes.byteLength).toBeLessThan(rawCatchupBytes.byteLength);
        const decodedRaw = ARENA_PROTOCOL.decodeCatchupBundle(rawCatchupBytes);
        const decodedLz4 = ARENA_PROTOCOL.decodeCatchupBundle(lz4Entry.bytes);
        expect(decodedLz4.snapshot?.stateBlob).toEqual(decodedRaw.snapshot?.stateBlob);
      }
      expect(p3.client.getState().hydratedSnapshotTick).not.toBeNull();

      // 4. Older-server compatibility: client opting into LZ4 seamlessly hydrates when server ignores query flag and sends RAW
      const seenOldServer: Array<{ readonly url: string; readonly bytes: Uint8Array }> = [];
      const p4 = await connectClient({
        displayName: 'NewClientOldServer',
        catchupSnapshotCompression: 'lz4',
        stripCompressionQuery: true,
        onCatchupResponse: (url, bytes) => {
          seenOldServer.push({ url, bytes });
        },
      });
      expect(seenOldServer).toHaveLength(1);
      expect(seenOldServer[0]?.url).toContain('snapshotCompression=lz4');
      expect(readCatchupSnapshotMode(seenOldServer[0]?.bytes ?? new Uint8Array(0))).toBe(
        SNAPSHOT_MODE_INLINE_RAW,
      );
      expect(p4.client.getState().hydratedSnapshotTick).not.toBeNull();

      // 5. All 4 clients (raw + opt-in LZ4 + old-server fallback) advance together, upload more raw snapshots, and converge bit-exact
      for (let i = 0; i < 10; i += 1) {
        p3.client.sendCommands([
          { tick: 0, seq: 0, playerId: 3, kind: ARENA_CMD_IMPULSE, argA: -14, argB: 20 },
        ]);
        await clock.advanceByAsync(200, 20);
      }

      p1.client.sendPause(true);
      await clock.advanceByAsync(600, 20);

      const peers = [p1, p2, p3, p4] as const;
      const exports = await Promise.all(peers.map((p) => p.host.exportState()));
      const ref = exports[0];
      expect(ref).toBeDefined();
      for (let i = 0; i < peers.length; i += 1) {
        const peer = peers[i];
        const exp = exports[i];
        if (peer === undefined || exp === undefined || ref === undefined) continue;
        expect(peer.errors).toEqual([]);
        expect(peer.client.getState().desyncAlert).toBeNull();
        expect(exp.tick).toBe(ref.tick);
        expect(digestsEqual(exp.hashes, ref.hashes)).toBe(true);
      }
    } finally {
      for (const dispose of disposables) {
        dispose();
      }
      await server.close();
      managedSql.close();
    }
  });
});
