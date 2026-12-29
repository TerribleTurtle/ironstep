import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FifoDelayQueue,
  LockstepClient,
  createLockstepClientAdapter,
} from '@terribleturtles/ironstep/net';
import type { RoomSocketConnection, RoomSocketHandlers } from '@terribleturtles/ironstep/net';
import { createInMemoryPeerPair } from '@terribleturtles/ironstep/node';
import {
  SNAPSHOT_MODE_INLINE_LZ4,
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  toUint8Array,
} from '@terribleturtles/ironstep/protocol';
import { DirectSimHost } from '@terribleturtles/ironstep/runtime';
import type { RuntimeScheduler, RuntimeTimerHandle } from '@terribleturtles/ironstep/runtime';
import { digestsEqual } from '@terribleturtles/ironstep/sim';
import type { SimModule } from '@terribleturtles/ironstep/sim';
import { startTidebreakNodeServer } from '../../../server/index.ts';
import {
  TIDEBREAK_REPLAY_CODEC,
} from '../sim/codec.ts';
import {
  CMD_PAINT_WALL,
  CMD_SET_BEACON,
  DEFAULT_COOP_PLAYERS,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  TIDEBREAK_SIM_VERSION,
  TIDEBREAK_TICK_HZ,
  createDefaultTidebreakConfig,
} from '../sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakMatchStatus,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakWorldDelta,
} from '../sim/config.ts';
import { createTidebreakSim } from '../sim/tidebreakSim.ts';
import { WasmTidebreakRuntime } from '../wasm/wasmTidebreakSim.ts';
import type { TidebreakNetworkProfile } from './impairment.ts';
import {
  TIDEBREAK_NETWORK_PROFILES,
  computeTransferDelayMs,
  createImpairedOpenSocketFn,
  inspectCatchupBundleWireSummary,
} from './impairment.ts';
import {
  TIDEBREAK_PROTOCOL_CODEC,
  TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
  parseTidebreakJoinRoomRequest,
} from './protocol.ts';
import type { TidebreakDigestSlot, TidebreakJoinRoomRequest } from './protocol.ts';
import {
  TIDEBREAK_TAB_CHANNEL_NAME,
  TIDEBREAK_TAB_MESSAGE_PREFIX,
} from './tidebreakRoomClient.ts';

const WASM_PATH = resolve(import.meta.dirname, '../../../public/tidebreak_sim.wasm');

type TidebreakSimModule = SimModule<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakWorldDelta,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes
>;

class VirtualClock implements RuntimeScheduler {
  private nowMs = 1_000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { dueAt: number; intervalMs: number | null; fn: () => void }
  >();

  public now(): number {
    return this.nowMs;
  }

  public setInterval(callback: () => void, ms: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, {
      dueAt: this.nowMs + Math.max(1, ms),
      intervalMs: Math.max(1, ms),
      fn: callback,
    });
    return { id };
  }

  public clearInterval(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public setTimeout(callback: () => void, ms: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, {
      dueAt: this.nowMs + Math.max(0, ms),
      intervalMs: null,
      fn: callback,
    });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public async flushMicrotasks(rounds = 3): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise<void>((resolveTick) => globalThis.setTimeout(resolveTick, 0));
    }
  }

  public async advanceBy(totalMs: number, stepMs = 25): Promise<void> {
    const target = this.nowMs + totalMs;
    while (this.nowMs < target) {
      this.nowMs = Math.min(target, this.nowMs + stepMs);
      let safety = 0;
      while (safety < 128) {
        safety += 1;
        let nextDueId: number | null = null;
        let nextDueAt = Infinity;
        for (const [id, entry] of this.timers) {
          if (entry.dueAt <= this.nowMs && entry.dueAt < nextDueAt) {
            nextDueAt = entry.dueAt;
            nextDueId = id;
          }
        }
        if (nextDueId === null) break;
        const entry = this.timers.get(nextDueId);
        if (entry === undefined) continue;
        if (entry.intervalMs === null) {
          this.timers.delete(nextDueId);
        } else {
          entry.dueAt += entry.intervalMs;
        }
        entry.fn();
      }
      await this.flushMicrotasks(3);
    }
  }
}

describe('apps/tidebreak /node server, impairment helpers & mixed JS+WASM 50k co-op sync', () => {
  it('serves /api/health, .wasm MIME, strict static containment, directory SQLite rooms, and rejects invalid requests', async () => {
    const tempParent = mkdtempSync(join(tmpdir(), 'tidebreak-node-srv-'));
    const distDir = join(tempParent, 'dist');
    const siblingDir = join(tempParent, 'dist-secret');
    const dataDir = join(tempParent, 'sqlite-data');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>Tidebreak</title>', 'utf8');
    writeFileSync(join(distDir, 'tidebreak_sim.wasm'), new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    writeFileSync(join(siblingDir, 'leak.txt'), 'SECRET', 'utf8');

    const srv = await startTidebreakNodeServer({ port: 0, distDir, dataDir });
    try {
      const health = await fetch(`${srv.origin}/api/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
      expect(health.headers.get('x-robots-tag')).toContain('noindex');
      const healthBody: unknown = await health.json();
      expect(
        typeof healthBody === 'object' &&
          healthBody !== null &&
          'storage' in healthBody &&
          healthBody.storage === 'sqlite-dir',
      ).toBe(true);

      const wasmRes = await fetch(`${srv.origin}/tidebreak_sim.wasm`);
      expect(wasmRes.status).toBe(200);
      expect(wasmRes.headers.get('content-type')).toBe('application/wasm');

      const traversal = await fetch(`${srv.origin}/..%2fdist-secret%2fleak.txt`);
      expect(traversal.status).toBe(404);
      expect(await traversal.text()).not.toContain('SECRET');

      const missingAsset = await fetch(`${srv.origin}/assets/nope.js`);
      expect(missingAsset.status).toBe(404);

      const joinOk = await fetch(`${srv.origin}/api/rooms/tb-sqlite-1/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seed: 9001,
          playerCount: 4,
          gridSize: 512,
          maxUnits: 50_000,
          initialUnits: 50_000,
          tickHz: 20,
        }),
      });
      expect(joinOk.status).toBe(200);
      const joinJson: unknown = await joinOk.json();
      expect(
        typeof joinJson === 'object' &&
          joinJson !== null &&
          'maxSnapshotBytes' in joinJson &&
          joinJson.maxSnapshotBytes === TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
      ).toBe(true);

      const badJoin = await fetch(`${srv.origin}/api/rooms/tb-sqlite-bad/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUnits: 999_999 }),
      });
      expect(badJoin.status).toBe(400);

      // initialUnits > default maxUnits (50,000) when maxUnits omitted must return 400 (never 500)
      const badInitialUnits = await fetch(`${srv.origin}/api/rooms/tb-sqlite-bad-init/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initialUnits: 80_000 }),
      });
      expect(badInitialUnits.status).toBe(400);
      expect(() => parseTidebreakJoinRoomRequest({ initialUnits: 80_000 })).toThrow(/initialUnits/i);
      expect(() => parseTidebreakJoinRoomRequest({ playerCount: 5 })).toThrow(/playerCount/i);
      expect(() => parseTidebreakJoinRoomRequest({ tickHz: 30 })).toThrow(/tickHz/i);

      await expect(
        startTidebreakNodeServer({ port: srv.port, distDir }),
      ).rejects.toThrow();
    } finally {
      await srv.close();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it('computes 4G/RTT transfer delays and preserves strict FIFO queue ordering', async () => {
    const p4g = TIDEBREAK_NETWORK_PROFILES['4g'];
    const lz4Delay = computeTransferDelayMs(1_150_000, p4g.rttMs, p4g.downMbps);
    const rawDelay = computeTransferDelayMs(2_260_000, p4g.rttMs, p4g.downMbps);
    expect(lz4Delay).toBeGreaterThan(800);
    expect(rawDelay).toBeGreaterThan(lz4Delay * 1.8);
    expect(computeTransferDelayMs(2_260_000, 0, 0)).toBe(0);

    const order: number[] = [];
    const queue = new FifoDelayQueue();
    await new Promise<void>((resolveDone) => {
      queue.enqueue(20, () => order.push(1));
      queue.enqueue(5, () => order.push(2));
      queue.enqueue(1, () => {
        order.push(3);
        resolveDone();
      });
    });
    queue.dispose();
    expect(order).toEqual([1, 2, 3]);

    // Switching from 4g -> lan mid-flight must NEVER let a 0ms frame overtake queued outbound frames
    let activeProf: TidebreakNetworkProfile = TIDEBREAK_NETWORK_PROFILES['4g'];
    const sentFrames: number[] = [];
    const openImpaired = createImpairedOpenSocketFn({
      getProfile: () => activeProf,
      baseOpenSocket: (_url, _protocols, handlers) => {
        handlers.onOpen();
        return {
          send: (data) => {
            if (data instanceof Uint8Array) sentFrames.push(data[0] ?? -1);
          },
          close: () => {},
        };
      },
    });
    const sock = await openImpaired('ws://local', [], {
      onOpen: () => {},
      onMessage: () => {},
      onClose: () => {},
      onError: () => {},
    });
    sock.send(new Uint8Array([1]));
    activeProf = TIDEBREAK_NETWORK_PROFILES.lan;
    sock.send(new Uint8Array([2]));
    await new Promise<void>((r) => globalThis.setTimeout(r, 80));
    sock.close(1000, 'done');
    expect(sentFrames).toEqual([1, 2]);
  });

  it(
    'syncs 50,000-unit 2P /node SQLite co-op (mixed Rust/WASM + Pure-TS when .wasm is built) with LZ4 upload, LZ4 catch-up late-join & bit-exact StateDigest',
    async () => {
      const requireWasm = process.env['REQUIRE_TIDEBREAK_WASM'] === '1';
      const hasWasm = existsSync(WASM_PATH);
      if (requireWasm && !hasWasm) {
        throw new Error(`REQUIRE_TIDEBREAK_WASM=1 set but missing ${WASM_PATH}`);
      }
      const wasmRuntime = hasWasm
        ? WasmTidebreakRuntime.instantiate(new Uint8Array(readFileSync(WASM_PATH)))
        : null;

      const tempDir = mkdtempSync(join(tmpdir(), 'tidebreak-coop-50k-'));
      const clock = new VirtualClock();
      const baseOrigin = 'http://tidebreak-coop.local';
      const roomId = 'mixed-50k-room';
      const seed = 0x20264444;
      const cfg = createDefaultTidebreakConfig(
        DEFAULT_UNIT_CAP,
        DEFAULT_GRID_SIZE,
        DEFAULT_COOP_PLAYERS,
      );

      const srv = await startTidebreakNodeServer({
        port: 0,
        dataDir: tempDir,
        allowedOrigins: [baseOrigin],
        nowMs: () => clock.now(),
        setTimer: (cb, delayMs) => clock.setTimeout(cb, delayMs),
        clearTimer: (handle) => {
          if (
            typeof handle === 'object' &&
            handle !== null &&
            'id' in handle &&
            typeof handle.id === 'number'
          ) {
            clock.clearTimeout({ id: handle.id });
          }
        },
      });
      const disposables: Array<() => void> = [];

      const clientAdapter = createLockstepClientAdapter<
        TidebreakConfig,
        TidebreakCommand,
        TidebreakDigestSlot,
        TidebreakMatchStatus,
        never
      >({
        protocol: TIDEBREAK_PROTOCOL_CODEC,
        activeMatchStatus: MATCH_ACTIVE,
        clientName: 'TidebreakTestClient',
        simVersion: TIDEBREAK_SIM_VERSION,
        defaultTickHz: TIDEBREAK_TICK_HZ,
        tabChannelName: TIDEBREAK_TAB_CHANNEL_NAME,
        tabMessagePrefix: TIDEBREAK_TAB_MESSAGE_PREFIX,
        replayCodec: TIDEBREAK_REPLAY_CODEC,
        createDefaultConfig: () => cfg,
      });

      const connectPeer = async (opts: {
        readonly displayName: string;
        readonly sim: TidebreakSimModule;
        readonly onOutbound?: (bytes: Uint8Array) => void;
        readonly onCatchup?: (bytes: Uint8Array) => void;
      }) => {
        const errors: string[] = [];
        let clientRef: LockstepClient<
          TidebreakConfig,
          TidebreakCommand,
          TidebreakJoinRoomRequest,
          TidebreakDigestSlot,
          TidebreakMatchStatus
        > | null = null;

        const host = new DirectSimHost<
          TidebreakConfig,
          TidebreakCommand,
          TidebreakWorldDelta,
          TidebreakHudState,
          TidebreakQueryReq,
          TidebreakQueryRes
        >(opts.sim, {
          scheduler: clock,
          tickHz: TIDEBREAK_TICK_HZ,
          timeline: { maxTotalSnapshotBytes: 16 * 1024 * 1024 },
          onConfirmedTick: (ev) => {
            clientRef?.notifyConfirmedTick(
              ev.sessionId,
              ev.tick,
              ev.branchId,
              ev.hashes,
              ev.hud?.matchStatus ?? MATCH_ACTIVE,
            );
          },
          onFrame: (frame, tel) => {
            clientRef?.notifySimFrame(
              tel.sessionId,
              frame.meta.tick,
              frame.meta.branchId,
              frame.meta.hashes,
              frame.meta.hud?.matchStatus ?? MATCH_ACTIVE,
            );
          },
          onError: (msg) => {
            errors.push(`host:${msg}`);
            clientRef?.notifySimError(msg);
          },
        });

        const client = new LockstepClient<
          TidebreakConfig,
          TidebreakCommand,
          TidebreakJoinRoomRequest,
          TidebreakDigestSlot,
          TidebreakMatchStatus
        >(host, clientAdapter, {
          baseOrigin,
          syncMode: 'lockstep',
          tickHz: TIDEBREAK_TICK_HZ,
          catchupSnapshotCompression: 'lz4',
          snapshotUploadCompression: 'lz4',
          maxSnapshotBytes: TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
          snapshotUploadIntervalTicks: 15,
          heartbeatIntervalTicks: 5,
          autoUploadSnapshots: true,
          createTabChannel: () => null,
          tabProbeTimeoutMs: 0,
          now: () => clock.now(),
          scheduleInterval: (cb, ms) => {
            const h = clock.setInterval(cb, ms);
            return () => clock.clearInterval(h);
          },
          scheduleTimeout: (cb, ms) => {
            const h = clock.setTimeout(cb, ms);
            return () => clock.clearTimeout(h);
          },
          fetchFn: async (input, init) => {
            const res = await srv.roomServer.handleFetch(
              new Request(input, init),
              '127.0.0.1',
            );
            if (input.includes('/catchup') && res.ok) {
              const raw = new Uint8Array(await res.arrayBuffer());
              opts.onCatchup?.(raw);
              return new Response(raw, { status: res.status, headers: res.headers });
            }
            return res;
          },
          openSocketFn: (
            url: string,
            protocols: readonly string[],
            handlers: RoomSocketHandlers,
          ): RoomSocketConnection => {
            const parsed = new URL(url);
            const rid = parsed.pathname.split('/')[3] ?? '';
            const pair = createInMemoryPeerPair();
            const conn = pair.connectClient({
              onOpen: () => handlers.onOpen(),
              onMessage: (d) => handlers.onMessage(d),
              onClose: (c, r) => handlers.onClose(c, r),
              onError: (m) => handlers.onError(m),
            });
            void srv.roomServer.attachWebSocket(rid, pair.serverSocket, {
              protocolHeader: protocols.join(', '),
              originHeader: baseOrigin,
              expectedOrigin: baseOrigin,
              remoteIp: '127.0.0.1',
            });
            return {
              send: (data) => {
                if (typeof data !== 'string') {
                  opts.onOutbound?.(toUint8Array(data).slice());
                }
                conn.send(data);
              },
              close: (c, r) => conn.close(c, r),
            };
          },
          onError: (msg) => errors.push(`client:${msg}`),
        });
        clientRef = client;
        disposables.push(() => {
          client.dispose();
          host.dispose();
        });

        await client.connect(roomId, {
          seed,
          playerCount: DEFAULT_COOP_PLAYERS,
          gridSize: DEFAULT_GRID_SIZE,
          maxUnits: DEFAULT_UNIT_CAP,
          initialUnits: DEFAULT_UNIT_CAP,
          tickHz: TIDEBREAK_TICK_HZ,
          displayName: opts.displayName,
        });
        await clock.flushMicrotasks(4);
        return { host, client, errors };
      };

      const wasmSim = wasmRuntime !== null ? wasmRuntime.createSim() : null;
      const jsSim2 = createTidebreakSim();
      const jsSim3 = createTidebreakSim();
      try {
        // 1. P1 (Rust/WASM when built) + P2 (Pure-TS) join at 50,000 units, paint walls & beacons,
        //    upload LZ4 snapshots, and reach 2-peer raw snapshotSha256 consensus across JS + WASM!
        const p1UploadFrames: Uint8Array[] = [];
        const p1 = await connectPeer({
          displayName: wasmSim !== null ? 'WasmHost' : 'JsHost',
          sim: wasmSim ?? createTidebreakSim(),
          onOutbound: (bytes) => {
            const op = bytes[0];
            if (
              op === WS_C2S_SNAPSHOT_UPLOAD ||
              op === WS_C2S_SNAPSHOT_UPLOAD_LZ4 ||
              op === WS_C2S_SNAPSHOT_UPLOAD_CHUNK
            ) {
              p1UploadFrames.push(bytes);
            }
          },
        });
        const p2 = await connectPeer({
          displayName: 'PureTsCorroborator',
          sim: jsSim2,
        });

        p1.client.sendCommands([
          { tick: 0, seq: 1, playerId: 1, kind: CMD_PAINT_WALL, argA: 244, argB: 244, argC: 3 },
          { tick: 0, seq: 2, playerId: 1, kind: CMD_SET_BEACON, argA: 286, argB: 230, argC: 2 },
        ]);
        p2.client.sendCommands([
          { tick: 0, seq: 1, playerId: 2, kind: CMD_PAINT_WALL, argA: 262, argB: 244, argC: 3 },
        ]);
        await clock.advanceBy(1_500, 25);

        expect(p1.errors).toEqual([]);
        expect(p2.errors).toEqual([]);
        expect(p1.client.getState().phase).toBe('connected');
        expect(p1.client.getState().appliedTick).toBeGreaterThanOrEqual(15);
        expect(p2.client.getState().appliedTick).toBeGreaterThanOrEqual(15);
        expect(p1UploadFrames.length).toBeGreaterThanOrEqual(1);
        expect(
          p1UploadFrames.some(
            (f) =>
              f[0] === WS_C2S_SNAPSHOT_UPLOAD_LZ4 ||
              f[0] === WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
          ),
        ).toBe(true);

        // 2. Late-joining P3 (Pure-TS) joins mid-match and hydrates via verified LZ4 catch-up!
        const p3Catchups: Uint8Array[] = [];
        const p3 = await connectPeer({
          displayName: 'PureTsLateJoin',
          sim: jsSim3,
          onCatchup: (bytes) => p3Catchups.push(bytes),
        });

        expect(p3Catchups).toHaveLength(1);
        const catchupBuf = p3Catchups[0]!;
        const summary = inspectCatchupBundleWireSummary(catchupBuf);
        expect(summary.compression).toBe('lz4');
        expect(summary.snapshotRawBytes).toBeGreaterThan(2_000_000);
        expect(summary.snapshotWireBytes).toBeLessThan(summary.snapshotRawBytes);
        const verLen = new DataView(catchupBuf.buffer, catchupBuf.byteOffset).getUint16(6, true);
        expect(catchupBuf[8 + verLen + 14]).toBe(SNAPSHOT_MODE_INLINE_LZ4);
        expect(p3.client.getState().hydratedSnapshotTick).not.toBeNull();

        // 3. Late-joiner issues commands, all 3 peers advance together, then pause to assert exact StateDigest
        p3.client.sendCommands([
          { tick: 0, seq: 1, playerId: 3, kind: CMD_PAINT_WALL, argA: 268, argB: 268, argC: 3 },
          { tick: 0, seq: 2, playerId: 3, kind: CMD_SET_BEACON, argA: 226, argB: 278, argC: 2 },
        ]);
        await clock.advanceBy(900, 25);

        p1.client.sendPause(true);
        await clock.advanceBy(600, 25);

        const [exp1, exp2, exp3] = await Promise.all([
          p1.host.exportState(),
          p2.host.exportState(),
          p3.host.exportState(),
        ]);
        expect(p1.errors).toEqual([]);
        expect(p2.errors).toEqual([]);
        expect(p3.errors).toEqual([]);
        expect(p1.client.getState().desyncAlert).toBeNull();
        expect(p2.client.getState().desyncAlert).toBeNull();
        expect(p3.client.getState().desyncAlert).toBeNull();
        expect(exp1.tick).toBeGreaterThanOrEqual(20);
        expect(exp1.tick).toBe(exp2.tick);
        expect(exp1.tick).toBe(exp3.tick);
        expect(digestsEqual(exp1.hashes, exp2.hashes)).toBe(true);
        expect(digestsEqual(exp1.hashes, exp3.hashes)).toBe(true);
        expect(exp1.hashes.slots).toEqual(exp2.hashes.slots);
        expect(exp1.hashes.slots).toEqual(exp3.hashes.slots);
        expect(exp1.snapshot.byteLength).toBeGreaterThan(2_000_000);
        expect(exp1.snapshot.byteLength).toBe(exp2.snapshot.byteLength);
        expect(exp1.snapshot.byteLength).toBe(exp3.snapshot.byteLength);
      } finally {
        for (const dispose of disposables) dispose();
        wasmSim?.dispose();
        await srv.close();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
