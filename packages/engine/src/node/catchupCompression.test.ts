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
  NET_TUNING,
  SNAPSHOT_MODE_INLINE_LZ4,
  SNAPSHOT_MODE_INLINE_RAW,
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_ERR_BAD_FRAME,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
  sha256Bytes,
  toUint8Array,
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

  it('supports opt-in LZ4 client-to-server snapshot uploads with raw snapshotSha256 consensus, canonical raw SQLite storage, older-server fallback, and pre-decode security guards', async () => {
    const baseOrigin = 'http://upload-compress.local';
    const roomId = 'upload-lz4-compat';
    const seed = 0x77112233;
    const cfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 3,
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
    const expectedRawSnapLen = 48 + cfg.entityCount * 16 + cfg.gridWidth * cfg.gridHeight;

    const connectClient = async (opts: {
      readonly displayName: string;
      readonly snapshotUploadCompression?: CatchupSnapshotCompression;
      readonly stripServerCapabilities?: boolean;
      readonly onClientOutboundFrame?: (bytes: Uint8Array) => void;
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

      const baseOpenSocket = createDirectOpenSocketFn(server, baseOrigin);
      const client = new LockstepClient<
        ArenaConfig,
        ArenaCmd,
        ArenaJoinRequest,
        ArenaDigestSlotLabel,
        ArenaMatchStatus
      >(host, createArenaClientAdapter(cfg), {
        baseOrigin,
        syncMode: 'lockstep',
        ...(opts.snapshotUploadCompression !== undefined
          ? { snapshotUploadCompression: opts.snapshotUploadCompression }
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
          const res = await server.handleFetch(new Request(input, init), '127.0.0.1');
          if (opts.stripServerCapabilities === true && new URL(input).pathname.endsWith('/join') && res.ok) {
            const parsed: unknown = await res.json();
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              const stripped: Record<string, unknown> = { ...parsed };
              delete stripped['snapshotUploadCompressions'];
              return Response.json(stripped, { status: res.status });
            }
          }
          return res;
        },
        openSocketFn: (url, protocols, handlers) => {
          const conn = baseOpenSocket(url, protocols, handlers);
          return {
            send(data) {
              if (data instanceof Uint8Array) {
                opts.onClientOutboundFrame?.(data.slice());
              }
              conn.send(data);
            },
            close(code, reason) {
              conn.close(code, reason);
            },
          };
        },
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
      const p1Uploads: Uint8Array[] = [];
      const p1 = await connectClient({
        displayName: 'HostLz4Uploader',
        snapshotUploadCompression: 'lz4',
        onClientOutboundFrame: (bytes) => {
          if (
            bytes[0] === WS_C2S_SNAPSHOT_UPLOAD ||
            bytes[0] === WS_C2S_SNAPSHOT_UPLOAD_LZ4
          ) {
            p1Uploads.push(bytes);
          }
        },
      });
      // Slot 2 stays default raw ('none') and corroborates raw snapshotSha256
      const p2 = await connectClient({ displayName: 'GuestRawCorroborator' });

      for (let i = 0; i < 12; i += 1) {
        p1.client.sendCommands([
          { tick: 0, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 7, argB: -4 },
        ]);
        await clock.advanceByAsync(200, 20);
      }

      // 1. P1 sent compressed WS_C2S_SNAPSHOT_UPLOAD_LZ4 frames strictly smaller than raw
      expect(p1Uploads.length).toBeGreaterThanOrEqual(1);
      expect(p1Uploads.every((f) => f[0] === WS_C2S_SNAPSHOT_UPLOAD_LZ4)).toBe(true);
      expect(p1Uploads[0]?.byteLength ?? Infinity).toBeLessThan(expectedRawSnapLen + 13);

      // 2. Stored SQLite snapshot is verified=1 with canonical raw bytes & raw SHA-256
      const storedRow = managedSql.port.queryOne(
        'SELECT tick, state_blob, verified FROM snapshots WHERE verified = 1 ORDER BY tick DESC LIMIT 1',
      );
      expect(storedRow).not.toBeNull();
      const storedBlob = storedRow?.['state_blob'];
      expect(storedBlob).toBeInstanceOf(Uint8Array);
      if (storedBlob instanceof Uint8Array) {
        expect(storedBlob.byteLength).toBe(expectedRawSnapLen);
      }

      // 3. Late-joining slot 3 with older-server emulation (stripped join capabilities) falls back to raw 0x03 uploads
      const p3Uploads: Uint8Array[] = [];
      const p3 = await connectClient({
        displayName: 'NewClientOldServerFallback',
        snapshotUploadCompression: 'lz4',
        stripServerCapabilities: true,
        onClientOutboundFrame: (bytes) => {
          if (
            bytes[0] === WS_C2S_SNAPSHOT_UPLOAD ||
            bytes[0] === WS_C2S_SNAPSHOT_UPLOAD_LZ4
          ) {
            p3Uploads.push(bytes);
          }
        },
      });
      expect(p3.client.getState().hydratedSnapshotTick).not.toBeNull();

      // Disconnect slot 1 & 2 so slot 3 becomes uploader, then force an upload -> must emit raw 0x03
      p1.client.disconnect();
      p2.client.disconnect();
      await clock.advanceByAsync(200, 20);
      const uploaded = await p3.client.uploadSnapshotNow();
      expect(uploaded).toBe(true);
      expect(p3Uploads.length).toBeGreaterThanOrEqual(1);
      expect(p3Uploads.every((f) => f[0] === WS_C2S_SNAPSHOT_UPLOAD)).toBe(true);
      expect(p3.errors).toEqual([]);

      // 4. Pre-decode security guards: spectator and zip-bomb LZ4 uploads are rejected cleanly
      const specJoinRes = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/${roomId}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spectator: true }),
        }),
        '127.0.0.1',
      );
      const specJoin = ARENA_PROTOCOL.parseJoinRoomResponse(await specJoinRes.json());
      expect(specJoin.snapshotUploadCompressions).toEqual(['lz4']);

      const specPair = createInMemoryPeerPair();
      const specErrors: number[] = [];
      const specClient = specPair.connectClient({
        onOpen: () => {},
        onMessage: (data) => {
          if (typeof data !== 'string') {
            const decoded = ARENA_PROTOCOL.decodeServerWsFrame(toUint8Array(data));
            if (decoded.type === 'error') {
              specErrors.push(decoded.errorCode);
            }
          }
        },
        onClose: () => {},
        onError: () => {},
      });
      await server.attachWebSocket(roomId, specPair.serverSocket, {
        protocolHeader: ARENA_PROTOCOL.buildClientWsProtocols(specJoin.sessionToken).join(', '),
        originHeader: baseOrigin,
        expectedOrigin: baseOrigin,
        remoteIp: '127.0.0.1',
      });
      await flushAsync(2);

      // Spectator sends zip-bomb LZ4 upload -> rejected with WS_ERR_UNAUTHORIZED before decompression
      const bombFrame = new Uint8Array(24);
      const bombView = new DataView(bombFrame.buffer);
      bombFrame[0] = WS_C2S_SNAPSHOT_UPLOAD_LZ4;
      bombView.setUint32(1, 0, true);
      bombView.setUint32(5, 1, true);
      bombView.setUint32(9, 1, true);
      bombView.setUint32(13, NET_TUNING.maxSnapshotBytes + 1024, true);
      specClient.send(bombFrame);
      await flushAsync(2);
      expect(specErrors).toContain(WS_ERR_UNAUTHORIZED);
      specClient.close(1000, 'done');

      // Active player sending zip-bomb LZ4 upload -> rejected with WS_ERR_BAD_FRAME
      const core = server.getRoomCore(roomId);
      expect(core).toBeDefined();
      const p3State = p3.client.getState();
      const p3ErrsBefore = p3.errors.length;
      const badPlayerPair = createInMemoryPeerPair();
      const badPlayerErrors: number[] = [];
      const badPlayerConn = badPlayerPair.connectClient({
        onOpen: () => {},
        onMessage: (data) => {
          if (typeof data !== 'string') {
            const decoded = ARENA_PROTOCOL.decodeServerWsFrame(toUint8Array(data));
            if (decoded.type === 'error') {
              badPlayerErrors.push(decoded.errorCode);
            }
          }
        },
        onClose: () => {},
        onError: () => {},
      });
      await server.attachWebSocket(roomId, badPlayerPair.serverSocket, {
        protocolHeader: ARENA_PROTOCOL.buildClientWsProtocols(
          p3.client.getSessionToken() ?? '',
        ).join(', '),
        originHeader: baseOrigin,
        expectedOrigin: baseOrigin,
        remoteIp: '127.0.0.1',
      });
      await flushAsync(2);
      bombView.setUint32(1, p3State.branchId, true);
      bombView.setUint32(5, Math.min(1, p3State.serverTick), true);
      badPlayerConn.send(bombFrame);
      await flushAsync(2);
      expect(badPlayerErrors).toContain(WS_ERR_BAD_FRAME);
      expect(p3ErrsBefore).toBe(0);
      badPlayerConn.close(1000, 'done');
    } finally {
      for (const dispose of disposables) {
        dispose();
      }
      await server.close();
      managedSql.close();
    }
  });

  it('transfers >4 MiB snapshots end-to-end via chunked WS uploads (<= 512 KiB/frame), raw sha256 consensus, LZ4 catch-up, and survives chaos faults', async () => {
    // 4.3 MiB raw snapshot (strictly exceeding NET_TUNING.maxSnapshotBytes = 4 MiB)
    const LARGE_RAW_BYTES = 4 * 1024 * 1024 + 300_000;
    const ROOM_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
    const seed = 0x51a9c0de;
    const cfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 3,
      entityCount: 256,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: false,
    };

    const clock = new VirtualClockScheduler();
    const managedSql = await openNodeSqliteRoomPort(':memory:');
    const roomId = 'large-chunk-room-1';
    const baseOrigin = 'http://large-chunk.local';
    const disposables: Array<() => void> = [];

    // Pad BenchmarkArenaSim snapshots with deterministic compressible tail to >4 MiB
    // while keeping valid BenchmarkArenaSim header bytes [0..48] intact.
    class PaddedLargeArenaSim extends BenchmarkArenaSim {
      public override getMaxSnapshotByteLength(): number {
        return LARGE_RAW_BYTES;
      }

      public override serializeInto(dest: Uint8Array): number {
        const written = super.serializeInto(dest);
        dest.fill(0, written, LARGE_RAW_BYTES);
        // Deterministic compressible pattern + tick stamp at tail so sha256 changes per tick
        for (let i = written; i < LARGE_RAW_BYTES; i += 4096) {
          dest[i] = (this.getTick() + (i >>> 12)) & 0xff;
        }
        return LARGE_RAW_BYTES;
      }

      public override serialize(): Uint8Array {
        const out = new Uint8Array(LARGE_RAW_BYTES);
        this.serializeInto(out);
        return out;
      }

      public override deserializeInPlace(bytes: Uint8Array): void {
        if (bytes.byteLength !== LARGE_RAW_BYTES) {
          throw new RangeError(
            `Expected ${LARGE_RAW_BYTES} B padded snapshot, got ${bytes.byteLength}`,
          );
        }
        const coreLen = 48 + cfg.entityCount * 16;
        super.deserializeInPlace(bytes.subarray(0, coreLen));
      }

      public override deserialize(bytes: Uint8Array): void {
        this.deserializeInPlace(bytes);
      }
    }

    const server = new NodeRoomServer({
      adapter: createArenaServerAdapter(cfg, () => clock.now()),
      openRoomSql: () => managedSql.port,
      parseJoinRequest: parseArenaJoinRequest,
      allowedOrigins: [baseOrigin],
      maxSnapshotBytes: ROOM_MAX_SNAPSHOT_BYTES,
      nowMs: () => clock.now(),
      setTimer: (cb, delayMs) => clock.setTimer(cb, delayMs),
      clearTimer: (handle) => clock.clearTimer(handle),
    });

    const connectLargePeer = async (
      displayName: string,
      onOutbound?: (bytes: Uint8Array) => void,
    ) => {
      const sim = new PaddedLargeArenaSim();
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
        timeline: { maxTotalSnapshotBytes: 16 * 1024 * 1024 },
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

      const baseOpenSocket = createDirectOpenSocketFn(server, baseOrigin);
      const client = new LockstepClient<
        ArenaConfig,
        ArenaCmd,
        ArenaJoinRequest,
        ArenaDigestSlotLabel,
        ArenaMatchStatus
      >(host, createArenaClientAdapter(cfg), {
        baseOrigin,
        now: () => clock.now(),
        scheduleInterval: (cb, ms) => clock.scheduleInterval(cb, ms),
        scheduleTimeout: (cb, ms) => clock.scheduleTimeout(cb, ms),
        snapshotUploadIntervalTicks: 12,
        heartbeatIntervalTicks: 4,
        catchupSnapshotCompression: 'lz4',
        snapshotUploadCompression: 'lz4',
        maxSnapshotBytes: ROOM_MAX_SNAPSHOT_BYTES,
        onError: (msg) => errors.push(msg),
        fetchFn: async (input, init) => {
          const res = await server.handleFetch(new Request(input, init), '127.0.0.1');
          return res;
        },
        openSocketFn: (wsUrl, protocols, handlers) => {
          const rawConn = baseOpenSocket(wsUrl, protocols, handlers);
          return {
            send: (data) => {
              if (typeof data !== 'string' && onOutbound !== undefined) {
                onOutbound(toUint8Array(data));
              }
              rawConn.send(data);
            },
            close: (code, reason) => rawConn.close(code, reason),
          };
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
        displayName,
      });
      await flushAsync(2);
      await clock.advanceByAsync(200, 20);
      return { host, client, errors };
    };

    try {
      const p1ChunkFrames: Uint8Array[] = [];
      const p1 = await connectLargePeer('LargeHost1', (bytes) => {
        if (bytes[0] === WS_C2S_SNAPSHOT_UPLOAD_CHUNK) {
          p1ChunkFrames.push(bytes);
        }
      });
      const p2 = await connectLargePeer('LargeGuest2');

      for (let i = 0; i < 10; i += 1) {
        p1.client.sendCommands([
          { tick: 0, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 5, argB: -3 },
        ]);
        await clock.advanceByAsync(160, 20);
      }

      // 1. P1 automatically chunked the >4 MiB upload into <= 512 KiB + 26 B WS frames
      expect(p1ChunkFrames.length).toBeGreaterThanOrEqual(1);
      for (const frame of p1ChunkFrames) {
        expect(frame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_CHUNK);
        expect(frame.byteLength).toBeLessThanOrEqual(
          NET_TUNING.snapshotUploadChunkBytes + 26,
        );
      }
      expect(p1.errors).toEqual([]);
      expect(p2.errors).toEqual([]);

      // 2. Canonical raw 4.3 MiB snapshot is verified=1 in SQLite after P1+P2 raw sha256 consensus
      const verifiedRow = managedSql.port.queryOne(
        'SELECT tick, state_blob, verified FROM snapshots WHERE verified = 1 ORDER BY tick DESC LIMIT 1',
      );
      expect(verifiedRow).not.toBeNull();
      const storedBlob = verifiedRow?.['state_blob'];
      expect(storedBlob).toBeInstanceOf(Uint8Array);
      if (storedBlob instanceof Uint8Array) {
        expect(storedBlob.byteLength).toBe(LARGE_RAW_BYTES);
      }

      // 3. P3 late-joins via GET /catchup?snapshotCompression=lz4 and hydrates the >4 MiB snapshot
      const p3 = await connectLargePeer('LargeLateJoin3');
      expect(p3.client.getState().hydratedSnapshotTick).not.toBeNull();
      expect(p3.errors).toEqual([]);

      // 4. Chaos fault checks: out-of-order chunk, zip-bomb chunk, and disconnect-mid-upload recovery
      const rawCatchup = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/${roomId}/catchup?snapshotCompression=lz4`),
        '127.0.0.1',
      );
      expect(rawCatchup?.status).toBe(200);
      const rawCatchupBytes = new Uint8Array(await rawCatchup!.arrayBuffer());
      // Default 4 MiB decoder still refuses >4 MiB snapshot (backward-compatible zip-bomb guard)
      expect(() => ARENA_PROTOCOL.decodeCatchupBundle(rawCatchupBytes)).toThrow(
        RangeError,
      );
      const optInDecoded = ARENA_PROTOCOL.decodeCatchupBundle(rawCatchupBytes, {
        maxSnapshotBytes: ROOM_MAX_SNAPSHOT_BYTES,
      });
      expect(optInDecoded.snapshot?.stateBlob.byteLength).toBe(LARGE_RAW_BYTES);

      // Re-attach slot 1 on a raw chaos socket to inject out-of-order, zip-bomb, and partial chunks
      const chaosJoinRes = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/${roomId}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionToken: p1.client.getSessionToken() ?? '' }),
        }),
        '127.0.0.1',
      );
      expect(chaosJoinRes?.status).toBe(200);
      const chaosJoin = ARENA_PROTOCOL.parseJoinRoomResponse(
        await chaosJoinRes!.json(),
      );
      expect(chaosJoin.maxSnapshotBytes).toBe(ROOM_MAX_SNAPSHOT_BYTES);
      expect(chaosJoin.snapshotUploadChunkBytes).toBe(
        NET_TUNING.snapshotUploadChunkBytes,
      );

      const chaosPair = createInMemoryPeerPair();
      const chaosErrors: number[] = [];
      const chaosConn = chaosPair.connectClient({
        onOpen: () => {},
        onMessage: (data) => {
          if (typeof data !== 'string') {
            const d = ARENA_PROTOCOL.decodeServerWsFrame(toUint8Array(data));
            if (d.type === 'error') chaosErrors.push(d.errorCode);
          }
        },
        onClose: () => {},
        onError: () => {},
      });
      await server.attachWebSocket(roomId, chaosPair.serverSocket, {
        protocolHeader: ARENA_PROTOCOL.buildClientWsProtocols(
          chaosJoin.sessionToken,
        ).join(', '),
        originHeader: baseOrigin,
        expectedOrigin: baseOrigin,
        remoteIp: '127.0.0.1',
      });
      await flushAsync(2);

      // Out-of-order chunk #1 with no active transfer -> WS_ERR_INVALID_SNAPSHOT
      const oooChunk = new Uint8Array(40);
      const oooView = new DataView(oooChunk.buffer);
      oooChunk[0] = WS_C2S_SNAPSHOT_UPLOAD_CHUNK;
      oooChunk[1] = 0;
      oooView.setUint32(2, chaosJoin.branchId, true);
      oooView.setUint32(6, chaosJoin.currentTick, true);
      oooView.setUint32(10, 0x1234, true);
      oooView.setUint32(14, 2048, true);
      oooView.setUint32(18, 2048, true);
      oooView.setUint16(22, 1, true);
      oooView.setUint16(24, 2, true);
      chaosConn.send(oooChunk);

      // Zip-bomb chunk declaring > ROOM_MAX_SNAPSHOT_BYTES -> WS_ERR_INVALID_SNAPSHOT pre-decode
      const bombChunk = oooChunk.slice();
      const bombView = new DataView(bombChunk.buffer);
      bombView.setUint32(14, ROOM_MAX_SNAPSHOT_BYTES + 1024, true);
      bombView.setUint32(18, ROOM_MAX_SNAPSHOT_BYTES + 1024, true);
      bombView.setUint16(22, 0, true);
      bombView.setUint16(24, 2, true);
      chaosConn.send(bombChunk);

      // Start a valid 2-chunk transfer (chunk #0) then disconnect abruptly -> server must clean pending buffer
      const partialChunk = oooChunk.slice();
      const partialView = new DataView(partialChunk.buffer);
      partialView.setUint32(14, 2048, true);
      partialView.setUint32(18, 2048, true);
      partialView.setUint16(22, 0, true);
      partialView.setUint16(24, 2, true);
      chaosConn.send(partialChunk);
      await flushAsync(2);
      expect(chaosErrors.filter((c) => c === WS_ERR_INVALID_SNAPSHOT).length).toBe(2);

      // Disconnect slot 1 abruptly mid-upload -> slot 2 becomes uploader and uploads cleanly!
      chaosConn.close(1000, 'mid-upload-drop');
      await clock.advanceByAsync(200, 20);
      const p2Uploaded = await p2.client.uploadSnapshotNow();
      expect(p2Uploaded).toBe(true);
      expect(p2.errors).toEqual([]);
      expect(p3.errors).toEqual([]);
    } finally {
      for (const dispose of disposables) {
        dispose();
      }
      await server.close();
      managedSql.close();
    }
  });
});
