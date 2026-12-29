import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  bytesToHex,
} from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/directSimHost.ts';
import type { RuntimeScheduler } from '../runtime/workerRuntime.ts';
import {
  ARENA_PROTOCOL,
  ARENA_REPLAY_CODEC,
  ArenaSim,
  encodeArenaConfig,
} from '../../test/helpers/lockstepClientHarness.ts';
import type {
  ArenaCommand,
  ArenaConfig,
  ArenaCustomS2C,
  ArenaHud,
  ArenaSlotLabel,
} from '../../test/helpers/lockstepClientHarness.ts';
import {
  LockstepClient,
  TabTokenLease,
  createLockstepHostBridge,
  defaultOpenBrowserSocket,
} from './index.ts';
import type {
  CreateRtcPeerConnectionFn,
  LockstepClientAdapter,
  RoomSocketHandlers,
  RtcDataChannelLike,
  RtcPeerConnectionLike,
  TabBroadcastChannel,
} from './index.ts';

describe('LockstepClient reconnect, hydration, browser socket lifecycle & TabTokenLease', () => {
  it('isolates custom TabTokenLease channel names and message prefixes across tabs', async () => {
    const listeners = new Set<(ev: { readonly data: unknown }) => void>();
    const openedChannels: string[] = [];
    const createChannel = (name: string): TabBroadcastChannel => {
      openedChannels.push(name);
      return {
        postMessage(data) {
          for (const listener of listeners) {
            listener({ data });
          }
        },
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          listeners.delete(listener);
        },
        close() {
          // no-op
        },
      };
    };

    const tabA = new TabTokenLease({
      createTabChannel: createChannel,
      channelName: 'arena.tabs.v1',
      messagePrefix: 'ar',
      tabId: 'tab-a',
    });
    const tabB = new TabTokenLease({
      createTabChannel: createChannel,
      channelName: 'arena.tabs.v1',
      messagePrefix: 'ar',
      tabId: 'tab-b',
    });

    tabA.claim('room-1', 'deadbeef', true);
    const claimed = await tabB.probe('room-1', 'deadbeef', () => false);
    expect(claimed).toBe(true);
    expect(openedChannels).toEqual(['arena.tabs.v1', 'arena.tabs.v1']);

    tabA.dispose();
    tabB.dispose();
  });

  it('transitions cleanly to error state and closes socket when canonical rehydration fails after a forged 0xd2 mismatch', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const sched: RuntimeScheduler = {
      now: () => 1000,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      scheduler: sched,
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
    });

    const dcBox: { dc: RtcDataChannelLike | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          return {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          const dc: RtcDataChannelLike = {
            label: 'ironstep.p2p',
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
          dcBox.dc = dc;
          pc.ondatachannel?.({ channel: dc });
          dc.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    let failNextCatchup = false;
    let wsClosed = false;
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'rehydrate-fail-arena',
              slot: 2,
              playerUid: 'uid-2',
              sessionToken: '2'.repeat(64),
              role: 'guest',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (failNextCatchup) {
          return new Response('Upstream 503', { status: 503 });
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', displayName: 'Host', connected: true },
                { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
              ],
              spectatorCount: 0,
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return {
          send() {},
          close() {
            wsClosed = true;
          },
        };
      },
    });
    clientRef = client;
    await client.connect('rehydrate-fail-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 1,
        signalKind: 'offer',
        payload: new TextEncoder().encode('offer:1'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    failNextCatchup = true;
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 1,
          entries: [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 9, dy: 0 }] }],
        },
        arenaCfg,
      ),
    });
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [], arenaCfg).frame,
    );
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }

    expect(wsClosed).toBe(true);
    expect(client.getState().phase).toBe('error');
    expect(client.getState().lastError).toContain('Canonical re-hydration failed');

    client.dispose();
    host.dispose();
  });

  it('orders DirectSimHost onFrame before onConfirmedTick without dropping same-tick terminal transitions and re-buffers preHydrationFrames when drain re-enters hydration', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 500,
      maxPlayers: 2,
      turbo: false,
    };

    // 1. P1-6: DirectSimHost + createLockstepHostBridge + LockstepClient in rollback mode:
    //    when predictedTick === confirmedTick on terminal tick 1 (hud.x >= 10 -> matchStatus = 1),
    //    terminal WS_C2S_HEARTBEAT (matchStatus = 1) MUST be sent immediately on tick 1 and appliedCount fires once!
    const sim1 = new ArenaSim();
    const bridge = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
      resolveMatchStatus: (hud) => ((hud?.x ?? 0) >= 10 ? 1 : 0),
    });
    const fakeSched: RuntimeScheduler = {
      now: () => 0,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    const host1 = new DirectSimHost(sim1, {
      tickHz: 60,
      scheduler: fakeSched,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });

    const sentHb1: { tick: number; matchStatus: 0 | 1 }[] = [];
    const appliedTicks1: number[] = [];
    const wsBox1: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const adapter1: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      createDefaultConfig: () => arenaCfg,
    };

    const client1 = new LockstepClient(host1, adapter1, {
      baseOrigin: 'http://arena.local',
      syncMode: 'rollback',
      autoUploadSnapshots: false,
      heartbeatIntervalTicks: 1000,
      scheduleInterval: () => () => {},
      onSimFrameApplied: (t) => appliedTicks1.push(t),
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'term-room',
            slot: 1,
            playerUid: 'u1',
            sessionToken: 'a'.repeat(64),
            role: 'host',
            simVersion: '1.0.0',
            seed: 42,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: 0,
          });
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 42,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: (_u, _p, handlers) => {
        wsBox1.handlers = handlers;
        handlers.onOpen();
        return {
          send(bytes) {
            if (bytes instanceof Uint8Array && bytes[0] === 0x02) {
              const dec = ARENA_PROTOCOL.decodeClientWsFrame(bytes, arenaCfg);
              if ('type' in dec && dec.type === 'heartbeat') {
                sentHb1.push({ tick: dec.tick, matchStatus: dec.matchStatus });
              }
            }
          },
          close() {},
        };
      },
    });
    bridge.attach(client1);
    await client1.connect('term-room');
    appliedTicks1.length = 0;

    // Authoritative tick 1 arrives while predictedTick === confirmedTick === 0, moving x to +15 (terminal status = 1!)
    wsBox1.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        0,
        1,
        [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 15, dy: 0 }],
        arenaCfg,
      ).frame,
    );
    expect(appliedTicks1).toEqual([1]);
    expect(sentHb1).toEqual([{ tick: 1, matchStatus: 1 }]);
    bridge.detach();
    client1.dispose();
    host1.dispose();

    // 2. P2-15: When draining preHydrationFrames re-enters this.hydrating = true (e.g. remoteBranch outside local window),
    //    trailing frames in preHydrationFrames MUST be re-buffered and applied AFTER the nested hydration completes!
    const sim2 = new ArenaSim();
    const bridge2 = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
    });
    const host2 = new DirectSimHost(sim2, {
      tickHz: 60,
      onFrame: bridge2.onFrame,
      onConfirmedTick: bridge2.onConfirmedTick,
    });
    const wsBox2: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let catchupCount = 0;
    let resolveFirstCatchup: ((res: Response) => void) | null = null;
    let resolveSecondCatchup: ((res: Response) => void) | null = null;

    const snapSim20 = new ArenaSim();
    snapSim20.init(42, arenaCfg);
    for (let t = 1; t <= 20; t++) snapSim20.step(t, []);
    const snap20Bytes = snapSim20.serialize();
    const snap20Root = snapSim20.hash().root;

    const snapSim10 = new ArenaSim();
    snapSim10.init(42, arenaCfg);
    snapSim10.setBranchId(1);
    for (let t = 1; t <= 10; t++) snapSim10.step(t, []);
    const snap10Bytes = snapSim10.serialize();
    const snap10Root = snapSim10.hash().root;

    const client2 = new LockstepClient(host2, adapter1, {
      baseOrigin: 'http://arena.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'nested-hyd-room',
            slot: 1,
            playerUid: 'u1',
            sessionToken: 'b'.repeat(64),
            role: 'host',
            simVersion: '1.0.0',
            seed: 42,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 20,
            paused: true,
            matchStatus: 0,
          });
        }
        catchupCount += 1;
        if (catchupCount === 1) {
          return new Promise<Response>((r) => {
            resolveFirstCatchup = r;
          });
        }
        return new Promise<Response>((r) => {
          resolveSecondCatchup = r;
        });
      },
      openSocketFn: (_u, _p, handlers) => {
        wsBox2.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    bridge2.attach(client2);

    const connectPromise = client2.connect('nested-hyd-room');
    for (let i = 0; i < 12 && resolveFirstCatchup === null; i++) {
      await Promise.resolve();
    }

    // While initial catchup (hydrated at snapshot floor tick 20) is in flight, server broadcasts:
    //   (a) remoteBranch(branchId=1, targetTick=10, paused=true) [< minReplayableTick=20 -> forces nested catchup!]
    //   (b) tick(branchId=1, tick=11, dx=+25) [must NOT be processed against stale pre-hydration state!]
    wsBox2.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
        branchId: 1,
        targetTick: 10,
        paused: false,
        actorSlot: 1,
      }),
    );
    wsBox2.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        1,
        11,
        [{ tick: 11, seq: 0, playerId: 1, kind: 1, dx: 25, dy: 0 }],
        arenaCfg,
      ).frame,
    );

    resolveFirstCatchup!(
      new Response(
        new Uint8Array(
          ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 42,
            config: arenaCfg,
            branchId: 0,
            currentTick: 20,
            paused: true,
            matchStatus: 0,
            snapshot: {
              tick: 20,
              branchId: 0,
              rootHash: snap20Root,
              stateBlob: snap20Bytes,
            },
            tickCommands: [],
            safeSpots: [],
          }),
        ),
        { status: 200 },
      ),
    );
    await connectPromise;

    for (let i = 0; i < 12 && resolveSecondCatchup === null; i++) {
      await Promise.resolve();
    }
    expect(resolveSecondCatchup).not.toBeNull();

    // Now resolve the nested branch-1 catchup at tick 10 -> re-buffered tick 11 (dx=+25) MUST replay after tick 10!
    resolveSecondCatchup!(
      new Response(
        new Uint8Array(
          ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 42,
            config: arenaCfg,
            branchId: 1,
            currentTick: 10,
            paused: false,
            matchStatus: 0,
            snapshot: {
              tick: 10,
              branchId: 1,
              rootHash: snap10Root,
              stateBlob: snap10Bytes,
            },
            tickCommands: [],
            safeSpots: [],
          }),
        ),
        { status: 200 },
      ),
    );
    for (let i = 0; i < 24; i++) {
      await Promise.resolve();
    }

    expect(client2.getState().branchId).toBe(1);
    expect(client2.getState().appliedTick).toBe(11);
    expect(sim2.getPosition().x).toBe(25);

    bridge2.detach();
    client2.dispose();
    host2.dispose();
  });

  it('aborts connect before assigning socket or fetching /catchup if socket closes before openSocketFn resolves', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 32,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const bridge = createLockstepHostBridge();
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    let catchupFetches = 0;
    let socketClosed = false;
    const client = new LockstepClient(host, adapter, {
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'early-close',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'd'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 88,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        catchupFetches += 1;
        return new Response(new Uint8Array(0), { status: 500 });
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        handlers.onOpen();
        handlers.onClose(1008, 'Kicked immediately');
        return {
          send() {},
          close() {
            socketClosed = true;
          },
        };
      },
    });
    bridge.attach(client);

    await expect(client.connect('early-close')).rejects.toThrow(/Kicked immediately/);
    expect(catchupFetches).toBe(0);
    expect(socketClosed).toBe(true);

    client.dispose();
    host.dispose();
  });

  it('defaultOpenBrowserSocket recovers from Blob arrayBuffer rejection and suppresses post-close Blob delivery', async () => {
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    let createdCloseCount = 0;

    class FakeBrowserWebSocket {
      public binaryType = 'blob';
      public readyState = 1;
      public constructor(_url: string, _protocols?: unknown) {}
      public addEventListener(type: string, fn: (ev: unknown) => void): void {
        let set = listeners.get(type);
        if (set === undefined) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      }
      public send(_data: unknown): void {}
      public close(_code?: number, _reason?: string): void {
        createdCloseCount += 1;
        this.readyState = 3;
      }
    }

    const emitWs = (type: string, ev: unknown): void => {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev);
      }
    };

    Object.defineProperty(globalThis, 'WebSocket', {
      value: FakeBrowserWebSocket,
      configurable: true,
      writable: true,
    });

    try {
      const received: (Uint8Array | ArrayBuffer | string)[] = [];
      const errors: string[] = [];
      let closedCalls = 0;

      const connPromise = defaultOpenBrowserSocket('ws://127.0.0.1/ws', ['v1'], {
        onOpen: () => {},
        onMessage: (data) => received.push(data),
        onClose: () => {
          closedCalls += 1;
        },
        onError: (msg) => errors.push(msg),
      });

      emitWs('open', {});
      const conn = await connPromise;

      // 1. Failing Blob must report error and NOT poison subsequent Blob frames
      const failingBlob = new Blob([new Uint8Array([1])]);
      failingBlob.arrayBuffer = async () => {
        throw new Error('corrupt blob');
      };
      const goodBlob = new Blob([new Uint8Array([9, 8, 7])]);
      emitWs('message', { data: failingBlob });
      emitWs('message', { data: goodBlob });

      await new Promise((r) => setTimeout(r, 20));
      expect(errors.length).toBe(1);
      expect(received).toEqual([new Uint8Array([9, 8, 7])]);

      // 2. Pending Blob resolving AFTER close() MUST NOT invoke onMessage
      const lateBlobBox: { resolve: ((buf: ArrayBuffer) => void) | null } = {
        resolve: null,
      };
      const lateBlob = new Blob([new Uint8Array([4, 5])]);
      lateBlob.arrayBuffer = () =>
        new Promise<ArrayBuffer>((resolve) => {
          lateBlobBox.resolve = resolve;
        });
      emitWs('message', { data: lateBlob });
      conn.close(1000, 'Done');
      emitWs('close', { code: 1000, reason: 'Done' });
      lateBlobBox.resolve?.(new Uint8Array([4, 5]).buffer);

      await new Promise((r) => setTimeout(r, 20));
      expect(createdCloseCount).toBe(1);
      expect(closedCalls).toBe(1);
      expect(received).toEqual([new Uint8Array([9, 8, 7])]);
    } finally {
      if (origDesc !== undefined) {
        Object.defineProperty(globalThis, 'WebSocket', origDesc);
      } else {
        Reflect.deleteProperty(globalThis, 'WebSocket');
      }
    }
  });
});
