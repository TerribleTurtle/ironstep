import { describe, expect, it } from 'vitest';
import { WorkerHost } from '../../engine/runtime/workerHost.ts';
import type { WorkerLike } from '../../engine/runtime/workerHost.ts';
import { WorkerRuntime } from '../../engine/runtime/workerRuntime.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from '../../engine/runtime/workerRuntime.ts';
import { writeSwarmConfigLE } from '../sim/codec.ts';
import { runHeadlessSwmrReplay } from '../sim/replay.ts';
import {
  BUILDING_PYLON,
  BUILDING_WALL,
  MAP_LAYOUT_OPEN,
  MATCH_STATUS_ACTIVE,
  PRESET_LARGE,
  SIM_VERSION,
  STANDARD_CONFIG,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
} from '../sim/config.ts';
import type {
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from '../sim/config.ts';
import { createSwarmSim } from '../sim/swarmSim.ts';
import {
  bytesToHex,
  decodeClientWsFrame,
  encodeCatchupBundle,
  encodeServerPauseStateFrame,
  encodeServerPendingCommandsFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRoomResetFrame,
  encodeServerSafeSpotFrame,
  encodeServerTickFrame,
  encodeServerWelcomeFrame,
} from './protocol.ts';
import type { JoinRoomRequest, JoinRoomResponse } from './protocol.ts';
import { RoomClient } from './roomClient.ts';
import type {
  PlacementFlashEvent,
  RoomSocketHandlers,
  TabBroadcastChannel,
} from './roomClient.ts';

const CLIENT_TEST_FIXTURES = {
  roomId: 'unit-relay-01',
  seed: 7777,
  sessionToken: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
} as const;

function createInMemoryWorkerHost(callbacks: {
  onFrame?: (
    tick: number,
    branchId: number,
    sessionId: number,
    rootHash: number,
  ) => void;
  onError?: (msg: string) => void;
}): {
  readonly host: WorkerHost<
    SwarmSimConfig,
    SwarmCommand,
    SwarmWorldDelta,
    SwarmHudTelemetry
  >;
  readonly getLatestRootHash: () => number;
} {
  let latestRoot = 0;
  let hostHandler:
    | ((
        ev: MessageEvent<
          WorkerToHostMessage<SwarmWorldDelta, SwarmHudTelemetry, SwarmCommand>
        >,
      ) => void)
    | null = null;

  const runtime = new WorkerRuntime(createSwarmSim(), {
    postMessage(msg) {
      hostHandler?.(new MessageEvent('message', { data: msg }));
    },
  });

  const workerLike: WorkerLike<
    SwarmSimConfig,
    SwarmCommand,
    SwarmWorldDelta,
    SwarmHudTelemetry
  > = {
    postMessage(msg: HostToWorkerMessage<SwarmSimConfig, SwarmCommand>) {
      runtime.handleMessage(msg);
    },
    get onmessage() {
      return hostHandler;
    },
    set onmessage(fn) {
      hostHandler = fn;
    },
    onerror: null,
    terminate() {
      runtime.dispose();
    },
  };

  const host = new WorkerHost(workerLike, {
    onFrame(frame, tel) {
      latestRoot = frame.meta.hashes.root;
      callbacks.onFrame?.(
        frame.meta.tick,
        frame.meta.branchId,
        tel.sessionId,
        frame.meta.hashes.root,
      );
    },
    onError(message) {
      callbacks.onError?.(message);
    },
  });

  return {
    host,
    getLatestRootHash: () => latestRoot,
  };
}

describe('RoomClient integration with WorkerHost (initFromSnapshot, pushRemoteBranch, exportState)', () => {
  it('hydrates WorkerHost via initFromSnapshot, renders pending ghosts across jitter, rewinds via pushRemoteBranch, and exports snapshots', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);

    // Prepare an authoritative reference simulation at tick 20 with a command at tick 22
    const refSim = createSwarmSim();
    refSim.init(CLIENT_TEST_FIXTURES.seed, config);
    for (let t = 1; t <= 20; t++) {
      refSim.step(t, []);
    }
    const snapAt20 = refSim.serialize();
    const hashAt20 = refSim.hash().root;

    const cmd22 = createPlaceBuildingCmd(22, 0, 1, 34, 40, BUILDING_WALL);
    refSim.step(21, []);
    refSim.step(22, [cmd22]);
    for (let t = 23; t <= 25; t++) {
      refSim.step(t, []);
    }
    const expectedHashAt25 = refSim.hash().root;

    const { commandsBlob: blob22 } = encodeServerTickFrame(0, 22, [cmd22], config);
    const catchupBytes = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: CLIENT_TEST_FIXTURES.seed,
      config,
      branchId: 0,
      currentTick: 25,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: {
        tick: 20,
        branchId: 0,
        rootHash: hashAt20,
        stateBlob: snapAt20,
      },
      tickCommands: [{ tick: 22, commandsBlob: blob22 }],
      safeSpots: [],
    });

    const socketBox: { current: RoomSocketHandlers | null } = { current: null };
    const sentFrames: Uint8Array[] = [];
    let clientRef: RoomClient | null = null;

    const { host, getLatestRootHash } = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        clientRef?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          {
            units: rootHash,
            buildings: rootHash,
            economy: rootHash,
            rng: rootHash,
            flow: rootHash,
            root: rootHash,
          },
          MATCH_STATUS_ACTIVE,
        );
      },
      onError(msg) {
        clientRef?.notifySimError(msg);
      },
    });

    const client = new RoomClient(host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: 1,
            playerUid: 'uid-1',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'host',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 25,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        return new Response(new Uint8Array(catchupBytes), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        socketBox.current = handlers;
        handlers.onOpen();
        handlers.onMessage(
          encodeServerWelcomeFrame({
            slot: 1,
            role: 'host',
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
            connectedMask: 0b01,
            uploaderSlot: 1,
            seed: CLIENT_TEST_FIXTURES.seed,
            branchId: 0,
            currentTick: 25,
            config,
          }),
        );
        return {
          send(data) {
            if (data instanceof Uint8Array) {
              sentFrames.push(data);
            }
          },
          close() {
            // no-op
          },
        };
      },
    });
    clientRef = client;

    const connectedState = await client.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(connectedState.phase).toBe('connected');
    expect(connectedState.hydratedSnapshotTick).toBe(20);
    expect(host.getTelemetry()?.tick).toBe(25);
    expect(host.getTelemetry()?.minReplayableTick).toBe(20);
    expect(getLatestRootHash()).toBe(expectedHashAt25);

    // Click tile -> immediate pending blueprint ghost recorded, then cleared once server tick confirms it
    expect(client.sendTileAction('place', 36, 40, BUILDING_PYLON)).toBe(true);
    expect(client.getPendingBlueprints().length).toBe(1);

    const cmd26 = createPlaceBuildingCmd(26, 0, 1, 36, 40, BUILDING_PYLON);
    const { frame: tick26Frame } = encodeServerTickFrame(0, 26, [cmd26], config);
    socketBox.current?.onMessage(tick26Frame);
    expect(host.getTelemetry()?.tick).toBe(26);
    expect(client.getPendingBlueprints().length).toBe(0);

    // Export Snapshot v6 via WorkerHost.exportState() and upload frame over WebSocket
    sentFrames.length = 0;
    const uploaded = await client.uploadSnapshotNow();
    expect(uploaded).toBe(true);
    const snapUploadFrame = sentFrames.find((f) => f[0] === 0x03);
    expect(snapUploadFrame).toBeDefined();
    if (snapUploadFrame !== undefined) {
      const parsedUpload = decodeClientWsFrame(snapUploadFrame, config);
      expect(parsedUpload.type).toBe('snapshotUpload');
      if (parsedUpload.type === 'snapshotUpload') {
        expect(parsedUpload.tick).toBe(26);
        expect(parsedUpload.rootHash).toBe(getLatestRootHash());
      }
    }

    // Receive remoteBranch rewind back to snapshot floor tick 20 -> calls WorkerHost.pushRemoteBranch
    socketBox.current?.onMessage(
      encodeServerRemoteBranchFrame({
        paused: false,
        actorSlot: 1,
        branchId: 1,
        targetTick: 20,
      }),
    );
    expect(host.getTelemetry()?.branchId).toBe(1);
    expect(host.getTelemetry()?.tick).toBe(20);
    expect(getLatestRootHash()).toBe(hashAt20);

    client.dispose();
    host.dispose();
  });

  it('waits for browser WebSocket open before fetching catch-up, rejects pre-open handshake failures, and drains 2-tick jitter buffer + pause flushes', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);

    class SyntheticCloseEvent extends Event {
      public readonly code: number;
      public readonly reason: string;

      public constructor(code: number, reason: string) {
        super('close');
        this.code = code;
        this.reason = reason;
      }
    }

    const instances: FakeBrowserWebSocket[] = [];

    class FakeBrowserWebSocket extends EventTarget {
      public static rejectOnConnect = false;
      public binaryType: BinaryType = 'blob';
      public readyState = 0;
      public readonly url: string;
      public readonly sent: Array<Uint8Array | string> = [];

      public constructor(url: string | URL, _protocols?: string | string[]) {
        super();
        this.url = String(url);
        instances.push(this);
        if (FakeBrowserWebSocket.rejectOnConnect) {
          queueMicrotask(() => {
            this.readyState = 3;
            this.dispatchEvent(new SyntheticCloseEvent(4401, 'Unauthorized'));
          });
        }
      }

      public triggerOpen(): void {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }

      public triggerServerBinary(bytes: Uint8Array): void {
        const copy = new Uint8Array(bytes);
        this.dispatchEvent(new MessageEvent('message', { data: copy.buffer }));
      }

      public send(data: Uint8Array | string): void {
        this.sent.push(data);
      }

      public close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.dispatchEvent(new SyntheticCloseEvent(code, reason));
      }
    }

    const origWs: unknown = Reflect.get(globalThis, 'WebSocket');
    Reflect.set(globalThis, 'WebSocket', FakeBrowserWebSocket);

    const { host: failHost } = createInMemoryWorkerHost({});
    const { host: liveHost } = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        liveClientRef?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          {
            units: rootHash,
            buildings: rootHash,
            economy: rootHash,
            rng: rootHash,
            flow: rootHash,
            root: rootHash,
          },
          MATCH_STATUS_ACTIVE,
        );
      },
    });
    let liveClientRef: RoomClient | null = null;

    try {
      const makeFetch = (onCatchupCalled: () => void) => async (url: string) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: 1,
            playerUid: 'uid-1',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'host',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        onCatchupCalled();
        const bundle = encodeCatchupBundle({
          simVersion: SIM_VERSION,
          seed: CLIENT_TEST_FIXTURES.seed,
          config,
          branchId: 0,
          currentTick: 0,
          paused: false,
          matchStatus: MATCH_STATUS_ACTIVE,
          snapshot: null,
          tickCommands: [],
          safeSpots: [],
        });
        return new Response(new Uint8Array(bundle), { status: 200 });
      };

      // 1. Pre-open handshake close rejects connect() and sets phase='error' without calling /catchup
      FakeBrowserWebSocket.rejectOnConnect = true;
      let failCatchups = 0;
      const failClient = new RoomClient(failHost, {
        baseOrigin: 'http://relay.local',
        fetchFn: makeFetch(() => {
          failCatchups++;
        }),
      });
      await expect(
        failClient.connect(CLIENT_TEST_FIXTURES.roomId),
      ).rejects.toThrow(/closed before open/);
      expect(failCatchups).toBe(0);
      expect(failClient.getState().phase).toBe('error');
      failClient.dispose();

      // 2. Real browser sequence: /catchup MUST NOT run until after WebSocket 'open' fires!
      FakeBrowserWebSocket.rejectOnConnect = false;
      instances.length = 0;
      let catchups = 0;
      const liveClient = new RoomClient(liveHost, {
        baseOrigin: 'http://relay.local',
        autoUploadSnapshots: false,
        // Uses default NET_TUNING.jitterBufferTicks = 2 and defaultOpenBrowserSocket!
        fetchFn: makeFetch(() => {
          catchups++;
        }),
      });
      liveClientRef = liveClient;

      const connectPromise = liveClient.connect(CLIENT_TEST_FIXTURES.roomId);
      await new Promise((r) => setTimeout(r, 15));
      const ws = instances[0];
      expect(ws).toBeDefined();
      // Socket is still CONNECTING (readyState === 0) -> /catchup has NOT been fetched yet!
      expect(catchups).toBe(0);
      expect(liveClient.getState().phase).toBe('connecting');

      // Fire WebSocket 'open' + welcome frame + live tick 1 arriving during hydration
      ws?.triggerOpen();
      ws?.triggerServerBinary(
        encodeServerWelcomeFrame({
          slot: 1,
          role: 'host',
          paused: false,
          matchStatus: MATCH_STATUS_ACTIVE,
          connectedMask: 0b01,
          uploaderSlot: 1,
          seed: CLIENT_TEST_FIXTURES.seed,
          branchId: 0,
          currentTick: 0,
          config,
        }),
      );
      const cmd1 = createPlaceBuildingCmd(1, 0, 1, 35, 40, BUILDING_WALL);
      ws?.triggerServerBinary(encodeServerTickFrame(0, 1, [cmd1], config).frame);

      const connected = await connectPromise;
      expect(connected.phase).toBe('connected');
      expect(catchups).toBe(1);

      // Tick 1 was buffered into the 2-tick jitter cushion (not yet drained because cushion needs 2 ticks)
      expect(liveHost.getTelemetry()?.tick).toBe(0);

      // Enqueue pending blueprint on tile (36, 40) -> stays visible until tick 2 actually drains
      expect(liveClient.sendTileAction('place', 36, 40, BUILDING_PYLON)).toBe(true);
      expect(liveClient.getPendingBlueprints().length).toBe(1);

      const cmd2 = createPlaceBuildingCmd(2, 0, 1, 36, 40, BUILDING_PYLON);
      ws?.triggerServerBinary(encodeServerTickFrame(0, 2, [cmd2], config).frame);
      // 2nd tick primes the cushion and schedules 50ms drain; blueprint still visible before drain
      expect(liveClient.getPendingBlueprints().length).toBe(1);

      // Wait ~130ms for both 50ms jitter ticks to drain cleanly
      await new Promise((r) => setTimeout(r, 140));
      expect(liveHost.getTelemetry()?.tick).toBe(2);
      expect(liveClient.getPendingBlueprints().length).toBe(0);

      // Burst of 6 ticks (3..8) immediately drains excess (> cushion + 2) down to 2 buffered ticks,
      // then pauseState(true) flushes the remaining 2 buffered ticks immediately to exact tick 8!
      for (let t = 3; t <= 8; t++) {
        ws?.triggerServerBinary(encodeServerTickFrame(0, t, [], config).frame);
      }
      expect((liveHost.getTelemetry()?.tick ?? 0) >= 4).toBe(true);

      ws?.triggerServerBinary(
        encodeServerPauseStateFrame({
          paused: true,
          matchStatus: MATCH_STATUS_ACTIVE,
          actorSlot: 1,
          branchId: 0,
          currentTick: 8,
        }),
      );
      expect(liveHost.getTelemetry()?.tick).toBe(8);
      expect(liveClient.getState().paused).toBe(true);

      liveClient.dispose();
    } finally {
      Reflect.set(globalThis, 'WebSocket', origWs);
      failHost.dispose();
      liveHost.dispose();
    }
  });
});

interface FakeTabChannelMessage {
  readonly data: unknown;
}

class FakeBroadcastHub {
  private readonly channels = new Map<string, Set<FakeBroadcastChannel>>();

  public createChannel(name: string): TabBroadcastChannel {
    const ch = new FakeBroadcastChannel(this, name);
    let set = this.channels.get(name);
    if (set === undefined) {
      set = new Set();
      this.channels.set(name, set);
    }
    set.add(ch);
    return ch;
  }

  public broadcast(sender: FakeBroadcastChannel, name: string, data: unknown): void {
    const peers = this.channels.get(name);
    if (peers === undefined) return;
    for (const peer of peers) {
      if (peer === sender || peer.closed) continue;
      // Mirror browser BroadcastChannel async delivery
      queueMicrotask(() => {
        if (!peer.closed) {
          peer.dispatch(data);
        }
      });
    }
  }

  public remove(channel: FakeBroadcastChannel, name: string): void {
    this.channels.get(name)?.delete(channel);
  }
}

class FakeBroadcastChannel implements TabBroadcastChannel {
  public closed = false;
  private readonly listeners = new Set<(ev: FakeTabChannelMessage) => void>();

  public constructor(
    private readonly hub: FakeBroadcastHub,
    private readonly name: string,
  ) {}

  public postMessage(message: unknown): void {
    if (this.closed) return;
    this.hub.broadcast(this, this.name, structuredClone(message));
  }

  public addEventListener(
    _type: 'message',
    listener: (ev: FakeTabChannelMessage) => void,
  ): void {
    this.listeners.add(listener);
  }

  public removeEventListener(
    _type: 'message',
    listener: (ev: FakeTabChannelMessage) => void,
  ): void {
    this.listeners.delete(listener);
  }

  public dispatch(data: unknown): void {
    const ev: FakeTabChannelMessage = { data };
    for (const listener of this.listeners) {
      listener(ev);
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.hub.remove(this, this.name);
  }
}

describe('RoomClient duplicate-tab token isolation and disconnect recovery', () => {
  const TOKEN_SLOT_1 =
    '1111111111111111111111111111111111111111111111111111111111111111';
  const TOKEN_SLOT_2 =
    '2222222222222222222222222222222222222222222222222222222222222222';

  function createSimpleMockRelay(
    config: SwarmSimConfig,
    options?: { readonly preClaimedSlot1?: boolean },
  ): {
    readonly joinRequests: JoinRoomRequest[];
    readonly socketHandlers: RoomSocketHandlers[];
    readonly fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
    readonly openSocketFn: (
      wsUrl: string,
      protocols: readonly string[],
      handlers: RoomSocketHandlers,
    ) => { send(data: Uint8Array | string): void; close(code?: number, reason?: string): void };
  } {
    const joinRequests: JoinRoomRequest[] = [];
    const socketHandlers: RoomSocketHandlers[] = [];
    let nextSlot = options?.preClaimedSlot1 === true ? 2 : 1;

    const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/join')) {
        const rawBody: unknown = JSON.parse(String(init?.body ?? '{}'));
        const body: JoinRoomRequest =
          typeof rawBody === 'object' &&
          rawBody !== null &&
          !Array.isArray(rawBody) &&
          typeof Reflect.get(rawBody, 'sessionToken') === 'string'
            ? { sessionToken: String(Reflect.get(rawBody, 'sessionToken')) }
            : {};
        joinRequests.push(body);
        let slot: number;
        let token: string;
        if (body.sessionToken === TOKEN_SLOT_1) {
          slot = 1;
          token = TOKEN_SLOT_1;
        } else if (body.sessionToken === TOKEN_SLOT_2) {
          slot = 2;
          token = TOKEN_SLOT_2;
        } else {
          slot = nextSlot++;
          token = slot === 1 ? TOKEN_SLOT_1 : TOKEN_SLOT_2;
        }
        const resp: JoinRoomResponse = {
          roomId: CLIENT_TEST_FIXTURES.roomId,
          slot,
          playerUid: `uid-${slot}`,
          sessionToken: token,
          role: slot === 1 ? 'host' : 'guest',
          simVersion: SIM_VERSION,
          seed: CLIENT_TEST_FIXTURES.seed,
          configHex: bytesToHex(writeSwarmConfigLE(config)),
          branchId: 0,
          currentTick: 0,
          paused: false,
          matchStatus: MATCH_STATUS_ACTIVE,
        };
        return Response.json(resp);
      }
      const bundle = encodeCatchupBundle({
        simVersion: SIM_VERSION,
        seed: CLIENT_TEST_FIXTURES.seed,
        config,
        branchId: 0,
        currentTick: 0,
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        snapshot: null,
        tickCommands: [],
        safeSpots: [],
      });
      return new Response(new Uint8Array(bundle), { status: 200 });
    };

    const openSocketFn = (
      _wsUrl: string,
      _protocols: readonly string[],
      handlers: RoomSocketHandlers,
    ) => {
      socketHandlers.push(handlers);
      return {
        send() {
          // No-op in mock socket
        },
        close() {
          // No-op in mock socket
        },
      };
    };

    return { joinRequests, socketHandlers, fetchFn, openSocketFn };
  }

  function createWiredClientHost(): {
    readonly host: ReturnType<typeof createInMemoryWorkerHost>['host'];
    readonly attachClient: (client: RoomClient) => void;
  } {
    let clientRef: RoomClient | null = null;
    const { host } = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        clientRef?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          {
            units: rootHash,
            buildings: rootHash,
            economy: rootHash,
            rng: rootHash,
            flow: rootHash,
            root: rootHash,
          },
          MATCH_STATUS_ACTIVE,
        );
      },
      onError(msg) {
        clientRef?.notifySimError(msg);
      },
    });
    return {
      host,
      attachClient(client: RoomClient) {
        clientRef = client;
      },
    };
  }

  it('omits cloned sessionStorage token in a duplicated tab so Slot #2 is claimed instead of evicting Slot #1, and still reclaims Slot #1 after reload', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const hub = new FakeBroadcastHub();
    const relay = createSimpleMockRelay(config);

    const storageTabA = new Map<string, string>();
    const wiredA = createWiredClientHost();
    const clientA = new RoomClient(wiredA.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storageTabA.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storageTabA.set(roomId, token);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wiredA.attachClient(clientA);

    const stateA = await clientA.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(stateA.slot).toBe(1);
    expect(storageTabA.get(CLIENT_TEST_FIXTURES.roomId)).toBe(TOKEN_SLOT_1);

    // Duplicate Tab: Tab B starts with an exact clone of Tab A's sessionStorage!
    const storageTabB = new Map<string, string>(storageTabA);
    const wiredB = createWiredClientHost();
    const clientB = new RoomClient(wiredB.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storageTabB.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storageTabB.set(roomId, token);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wiredB.attachClient(clientB);

    const stateB = await clientB.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(relay.joinRequests[1]?.sessionToken).toBeUndefined();
    expect(stateB.slot).toBe(2);
    expect(storageTabB.get(CLIENT_TEST_FIXTURES.roomId)).toBe(TOKEN_SLOT_2);
    expect(clientA.getState().phase).toBe('connected');

    // Simulate Tab A refresh (F5): Tab A unloads, then Tab A2 boots with TOKEN_SLOT_1
    clientA.dispose();
    const wiredA2 = createWiredClientHost();
    const clientA2 = new RoomClient(wiredA2.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storageTabA.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storageTabA.set(roomId, token);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wiredA2.attachClient(clientA2);

    const stateA2 = await clientA2.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(relay.joinRequests[2]?.sessionToken).toBe(TOKEN_SLOT_1);
    expect(stateA2.slot).toBe(1);

    clientA2.dispose();
    clientB.dispose();
    wiredA.host.dispose();
    wiredA2.host.dispose();
    wiredB.host.dispose();
  });

  it('breaks simultaneous duplicate-tab probes deterministically so only one tab reuses the cloned token', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const hub = new FakeBroadcastHub();
    const relay = createSimpleMockRelay(config, { preClaimedSlot1: true });

    const storageA = new Map<string, string>([[CLIENT_TEST_FIXTURES.roomId, TOKEN_SLOT_1]]);
    const storageB = new Map<string, string>([[CLIENT_TEST_FIXTURES.roomId, TOKEN_SLOT_1]]);

    const wiredA = createWiredClientHost();
    const wiredB = createWiredClientHost();

    const clientA = new RoomClient(wiredA.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storageA.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storageA.set(roomId, token);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wiredA.attachClient(clientA);
    const clientB = new RoomClient(wiredB.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storageB.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storageB.set(roomId, token);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wiredB.attachClient(clientB);

    const [stateA, stateB] = await Promise.all([
      clientA.connect(CLIENT_TEST_FIXTURES.roomId),
      clientB.connect(CLIENT_TEST_FIXTURES.roomId),
    ]);

    const sentTokens = relay.joinRequests.map((r) => r.sessionToken);
    expect(sentTokens.filter((t) => t === TOKEN_SLOT_1)).toHaveLength(1);
    expect(sentTokens.filter((t) => t === undefined)).toHaveLength(1);
    expect(new Set([stateA.slot, stateB.slot])).toEqual(new Set([1, 2]));

    clientA.dispose();
    clientB.dispose();
    wiredA.host.dispose();
    wiredB.host.dispose();
  });

  it('surfaces unexpected socket close as phase=error with actionable message, invokes onError, preserves roomId, and releases token lease', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const hub = new FakeBroadcastHub();
    const relay = createSimpleMockRelay(config);
    const reportedErrors: string[] = [];
    const storage = new Map<string, string>();

    const wired1 = createWiredClientHost();
    const client = new RoomClient(wired1.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storage.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storage.set(roomId, token);
      },
      onError: (msg) => {
        reportedErrors.push(msg);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wired1.attachClient(client);

    await client.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(client.getState().phase).toBe('connected');

    // Simulate server eviction (Superseded by reconnect)
    relay.socketHandlers[0]?.onClose(1000, 'Superseded by reconnect');
    const afterEvict = client.getState();
    expect(afterEvict.phase).toBe('error');
    expect(afterEvict.roomId).toBe(CLIENT_TEST_FIXTURES.roomId);
    expect(afterEvict.lastError).toMatch(/another tab|Superseded/i);
    expect(reportedErrors.length).toBe(1);

    // Token claim must be released after unexpected close so another tab (or retry) can reuse it
    const wired2 = createWiredClientHost();
    const client2 = new RoomClient(wired2.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 25,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (roomId) => storage.get(roomId) ?? null,
      writeStoredToken: (roomId, token) => {
        storage.set(roomId, token);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wired2.attachClient(client2);
    const state2 = await client2.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(relay.joinRequests[1]?.sessionToken).toBe(TOKEN_SLOT_1);
    expect(state2.slot).toBe(1);

    // Explicit disconnect clears phase, roomId, and lastError cleanly
    client2.disconnect();
    expect(client2.getState().phase).toBe('disconnected');
    expect(client2.getState().roomId).toBeNull();
    expect(client2.getState().lastError).toBeNull();

    // Abrupt TCP drop with empty reason must also surface phase=error + onError
    const errors2: string[] = [];
    const wired3 = createWiredClientHost();
    const client3 = new RoomClient(wired3.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      onError: (msg) => {
        errors2.push(msg);
      },
      fetchFn: relay.fetchFn,
      openSocketFn: relay.openSocketFn,
    });
    wired3.attachClient(client3);
    await client3.connect(CLIENT_TEST_FIXTURES.roomId);
    relay.socketHandlers[2]?.onClose(1006, '');
    expect(client3.getState().phase).toBe('error');
    expect(client3.getState().lastError).toMatch(/1006/);
    expect(errors2.length).toBe(1);

    client.dispose();
    client2.dispose();
    client3.dispose();
    wired1.host.dispose();
    wired2.host.dispose();
    wired3.host.dispose();
  });

  it('assembles a tick-0 verifiable .swmr replay for snapshot-hydrated late joiners via catchup?ignoreSnapshots=1 and guards branch mismatch', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);

    // Build an authoritative match with commands before snapshot (tick 6), after snapshot (tick 23),
    // and ahead of the client's local export tick (tick 28) to prove strict <= exported.tick filtering.
    const refSim = createSwarmSim();
    refSim.init(CLIENT_TEST_FIXTURES.seed, config);
    const cmd6 = createPlaceBuildingCmd(6, 0, 1, 35, 40, BUILDING_WALL);
    const cmd23 = createPlaceBuildingCmd(23, 0, 2, 36, 40, BUILDING_PYLON);
    const cmd28 = createPlaceBuildingCmd(28, 0, 1, 37, 40, BUILDING_WALL);

    for (let t = 1; t <= 20; t++) {
      refSim.step(t, t === 6 ? [cmd6] : []);
    }
    const snapAt20 = refSim.serialize();
    const hashAt20 = refSim.hash().root;

    for (let t = 21; t <= 25; t++) {
      refSim.step(t, t === 23 ? [cmd23] : []);
    }
    const expectedHashAt25 = refSim.hash().root;

    const { commandsBlob: blob6 } = encodeServerTickFrame(0, 6, [cmd6], config);
    const { commandsBlob: blob23 } = encodeServerTickFrame(0, 23, [cmd23], config);
    const { commandsBlob: blob28 } = encodeServerTickFrame(0, 28, [cmd28], config);

    const snapshotCatchupBytes = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: CLIENT_TEST_FIXTURES.seed,
      config,
      branchId: 0,
      currentTick: 25,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: {
        tick: 20,
        branchId: 0,
        rootHash: hashAt20,
        stateBlob: snapAt20,
      },
      tickCommands: [{ tick: 23, commandsBlob: blob23 }],
      safeSpots: [],
    });

    let serverBranchForExport = 0;
    const requestedUrls: string[] = [];
    const wired = createWiredClientHost();

    const client = new RoomClient(wired.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: 2,
            playerUid: 'uid-late',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'guest',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 25,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        if (url.includes('ignoreSnapshots=1')) {
          const fullBundle = encodeCatchupBundle({
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            config,
            branchId: serverBranchForExport,
            currentTick: 28,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
            snapshot: null,
            tickCommands: [
              { tick: 6, commandsBlob: blob6 },
              { tick: 23, commandsBlob: blob23 },
              { tick: 28, commandsBlob: blob28 },
            ],
            safeSpots: [],
          });
          return new Response(new Uint8Array(fullBundle), { status: 200 });
        }
        return new Response(new Uint8Array(snapshotCatchupBytes), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        handlers.onOpen();
        return {
          send() {
            // no-op
          },
          close() {
            // no-op
          },
        };
      },
    });
    wired.attachClient(client);

    const state = await client.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(state.hydratedSnapshotTick).toBe(20);
    expect(wired.host.getTelemetry()?.minReplayableTick).toBe(20);
    expect(wired.host.getTelemetry()?.tick).toBe(25);

    const exported = await client.exportFullSwmrReplay();
    expect(exported.usedCatchupHistory).toBe(true);
    expect(exported.tick).toBe(25);
    expect(exported.seed).toBe(CLIENT_TEST_FIXTURES.seed);
    expect(requestedUrls.some((u) => u.includes('/catchup?ignoreSnapshots=1'))).toBe(true);

    // Tick-0 headless replay verification must match local rootHash bit-for-bit with cmd28 excluded
    const summary = runHeadlessSwmrReplay(exported.bytes);
    expect(summary.rootHashMatches).toBe(true);
    expect(summary.finalTick).toBe(25);
    expect(summary.commandCount).toBe(2);
    expect(summary.actualHashes.root).toBe(expectedHashAt25);

    // Branch mismatch during late-joiner export must fail loudly instead of emitting a mismatched replay
    serverBranchForExport = 1;
    await expect(client.exportFullSwmrReplay()).rejects.toThrow(/branched during replay export/i);

    client.dispose();
    wired.host.dispose();
  });

  it('enforces explicit spectator/guest client guards, throttles cursor hover frames, promotes paused blueprints across jitter with placement flashes, and syncs branchId on WS_S2C_ROOM_RESET', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 3);
    const sentSpectatorFrames: Uint8Array[] = [];
    const specWired = createWiredClientHost();

    const specCatchup = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: CLIENT_TEST_FIXTURES.seed,
      config,
      branchId: 0,
      currentTick: 5,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    const specSocketBox: { current: RoomSocketHandlers | null } = { current: null };
    const specClient = new RoomClient(specWired.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: 0,
            playerUid: 'uid-spec',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'spectator',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 5,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        return new Response(new Uint8Array(specCatchup), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        specSocketBox.current = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (data instanceof Uint8Array) {
              sentSpectatorFrames.push(data);
            }
          },
          close() {
            // no-op
          },
        };
      },
    });
    specWired.attachClient(specClient);

    await specClient.connect(CLIENT_TEST_FIXTURES.roomId, { spectator: true });
    specSocketBox.current?.onMessage(
      encodeServerRewindProposalFrame({
        proposerSlot: 1,
        votesRequired: 2,
        votedMask: 0b01,
        pause: true,
        branchId: 0,
        targetTick: 2,
      }),
    );
    specSocketBox.current?.onMessage(
      encodeServerSafeSpotFrame({
        disconnectedSlot: 2,
        safeSpotId: 3,
        branchId: 0,
        tick: 4,
      }),
    );

    expect(specClient.sendTileAction('place', 10, 10, BUILDING_WALL)).toBe(false);
    expect(
      specClient.sendCommands([createPlaceBuildingCmd(0, 0, 1, 10, 10, BUILDING_WALL)]),
    ).toBe(false);
    expect(specClient.sendPause(true)).toBe(false);
    expect(specClient.sendContinueSandbox()).toBe(false);
    expect(specClient.requestRewind(2, true, 'manual')).toBe(false);
    expect(specClient.approvePendingRewind()).toBe(false);
    expect(specClient.cancelOrDeclineRewind()).toBe(false);
    expect(specClient.dismissSafeSpot(3)).toBe(false);
    expect(
      specClient.sendHostReset({
        presetId: PRESET_LARGE,
        mapLayoutId: MAP_LAYOUT_OPEN,
        paused: true,
        seed: 123,
      }),
    ).toBe(false);
    expect(specClient.sendCursorHover(12, 14, 'inspect', 0)).toBe(false);
    expect(sentSpectatorFrames.length).toBe(0);

    specClient.dispose();
    specWired.host.dispose();

    // Guest client: cursor throttling, paused blueprint promotion + placement flash, and roomReset branch sync on real WorkerHost
    const guestSent: Uint8Array[] = [];
    const flashesSeen: PlacementFlashEvent[] = [];
    const guestSocketBox: { current: RoomSocketHandlers | null } = { current: null };
    const guestWired = createWiredClientHost();

    const guestClient = new RoomClient(guestWired.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 2,
      cursorThrottleMs: 60,
      autoUploadSnapshots: false,
      onPlacementFlashes: (flashes) => {
        flashesSeen.push(...flashes);
      },
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: 2,
            playerUid: 'uid-guest',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'guest',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 0,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        const pausedCatchup = encodeCatchupBundle({
          simVersion: SIM_VERSION,
          seed: CLIENT_TEST_FIXTURES.seed,
          config,
          branchId: 0,
          currentTick: 0,
          paused: true,
          pausedBySlot: 1,
          matchStatus: MATCH_STATUS_ACTIVE,
          snapshot: null,
          tickCommands: [],
          safeSpots: [],
        });
        return new Response(new Uint8Array(pausedCatchup), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        guestSocketBox.current = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (data instanceof Uint8Array) {
              guestSent.push(data);
            }
          },
          close() {
            // no-op
          },
        };
      },
    });
    guestWired.attachClient(guestClient);
    await guestClient.connect(CLIENT_TEST_FIXTURES.roomId);

    // Guest cannot sendHostReset
    expect(
      guestClient.sendHostReset({
        presetId: PRESET_LARGE,
        mapLayoutId: MAP_LAYOUT_OPEN,
        paused: true,
        seed: 555,
      }),
    ).toBe(false);

    // Cursor throttle: leading frame sent immediately, duplicate tile skipped, burst coalesced to trailing tile
    expect(guestClient.sendCursorHover(10, 10, 'place', BUILDING_WALL)).toBe(true);
    expect(guestClient.sendCursorHover(10, 10, 'place', BUILDING_WALL)).toBe(false);
    expect(guestClient.sendCursorHover(11, 10, 'place', BUILDING_WALL)).toBe(true);
    expect(guestClient.sendCursorHover(12, 10, 'place', BUILDING_WALL)).toBe(true);
    expect(guestSent.filter((f) => f[0] === 0x0a).length).toBe(1);
    await new Promise((r) => setTimeout(r, 85));
    const cursorFrames = guestSent
      .filter((f) => f[0] === 0x0a)
      .map((f) => decodeClientWsFrame(f));
    expect(cursorFrames.length).toBe(2);
    expect(cursorFrames[1]).toMatchObject({ type: 'cursor', tileX: 12, tileY: 10 });

    // Player directory + paused pendingCommands -> unpause -> 2-tick jitter drain -> flash emitted & blueprint cleared
    guestSocketBox.current?.onMessage(
      encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 3,
        spectatorCount: 0,
        players: [
          { slot: 1, role: 'host', displayName: 'Atlas', connected: true },
          { slot: 2, role: 'guest', displayName: 'Nova', connected: true },
        ],
      }),
    );
    const cmd1 = createPlaceBuildingCmd(1, 0, 1, 40, 34, BUILDING_PYLON);
    guestSocketBox.current?.onMessage(
      encodeServerPendingCommandsFrame(
        { branchId: 0, tick: 1, commands: [cmd1] },
        config,
      ),
    );
    expect(guestClient.getPendingBlueprints()).toHaveLength(1);
    expect(guestClient.getPendingBlueprints()[0]).toMatchObject({
      playerId: 1,
      plannerName: 'Atlas',
      paused: true,
    });

    guestSocketBox.current?.onMessage(
      encodeServerPauseStateFrame({
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        actorSlot: 1,
        branchId: 0,
        currentTick: 0,
      }),
    );
    // Blueprint stays visible (promoted to paused=false) until tick 1 actually drains through the 2-tick jitter buffer
    expect(guestClient.getPendingBlueprints()).toHaveLength(1);
    expect(guestClient.getPendingBlueprints()[0]?.paused).toBe(false);

    guestSocketBox.current?.onMessage(encodeServerTickFrame(0, 1, [cmd1], config).frame);
    guestSocketBox.current?.onMessage(encodeServerTickFrame(0, 2, [], config).frame);
    await new Promise((r) => setTimeout(r, 140));
    expect(guestWired.host.getTelemetry()?.tick).toBe(2);
    expect(guestClient.getPendingBlueprints()).toHaveLength(0);
    expect(flashesSeen).toEqual([
      {
        tileX: 40,
        tileY: 34,
        playerId: 1,
        buildingId: BUILDING_PYLON,
      },
    ]);

    // WS_S2C_ROOM_RESET with branchId=4 on real WorkerHost must sync Timeline to branchId=4 so post-reset tick 1 steps cleanly!
    const resetConfig = createCompetitiveConfig(
      { ...STANDARD_CONFIG, mapLayoutId: MAP_LAYOUT_OPEN },
      3,
    );
    guestSocketBox.current?.onMessage(
      encodeServerRoomResetFrame({
        actorSlot: 1,
        paused: false,
        seed: 54321,
        branchId: 4,
        config: resetConfig,
      }),
    );
    expect(guestWired.host.getTelemetry()?.branchId).toBe(4);
    expect(guestWired.host.getTelemetry()?.tick).toBe(0);

    guestSocketBox.current?.onMessage(encodeServerTickFrame(4, 1, [], resetConfig).frame);
    guestSocketBox.current?.onMessage(encodeServerTickFrame(4, 2, [], resetConfig).frame);
    await new Promise((r) => setTimeout(r, 140));
    expect(guestWired.host.getTelemetry()?.branchId).toBe(4);
    expect(guestWired.host.getTelemetry()?.tick).toBe(2);

    guestClient.dispose();
    guestWired.host.dispose();
  });

  it('isolates spectator token storage from player seats and ignores stale buffered WS_S2C_WELCOME frames after /catchup branch advances', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 3);
    const tokenStore = new Map<string, string>();
    const joinPayloads: Array<{ spectator?: unknown; sessionToken?: unknown }> = [];

    const wired = createWiredClientHost();
    const catchupBranch1 = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: CLIENT_TEST_FIXTURES.seed,
      config,
      branchId: 1,
      currentTick: 0,
      paused: true,
      pausedBySlot: 1,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    let joinSeq = 0;
    const client = new RoomClient(wired.host, {
      baseOrigin: 'http://relay.local',
      readStoredToken: (id) => tokenStore.get(id) ?? null,
      writeStoredToken: (id, tok) => {
        tokenStore.set(id, tok);
      },
      createTabChannel: () => null,
      fetchFn: async (url, init) => {
        if (url.endsWith('/join')) {
          const parsed: unknown = JSON.parse(String(init?.body ?? '{}'));
          const bodyObj =
            typeof parsed === 'object' && parsed !== null
              ? {
                  spectator: 'spectator' in parsed ? parsed.spectator : undefined,
                  sessionToken: 'sessionToken' in parsed ? parsed.sessionToken : undefined,
                }
              : {};
          joinPayloads.push(bodyObj);
          joinSeq++;
          const isSpec = bodyObj.spectator === true;
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: isSpec ? 0 : 1,
            playerUid: isSpec ? 'uid-spec-isolated' : 'uid-host-isolated',
            sessionToken: isSpec ? 'bb'.repeat(32) : 'aa'.repeat(32),
            role: isSpec ? 'spectator' : 'host',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 50,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        return new Response(new Uint8Array(catchupBranch1), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        handlers.onOpen();
        // Server accepts WS on branch 0 tick 50 unpaused BEFORE /catchup observes branch 1 tick 0 paused
        handlers.onMessage(
          encodeServerWelcomeFrame({
            slot: joinSeq === 1 ? 0 : 1,
            role: joinSeq === 1 ? 'spectator' : 'host',
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
            connectedMask: 0b01,
            uploaderSlot: 1,
            seed: CLIENT_TEST_FIXTURES.seed,
            branchId: 0,
            currentTick: 50,
            config,
          }),
        );
        return {
          send() {
            // no-op
          },
          close() {
            // no-op
          },
        };
      },
    });
    wired.attachClient(client);

    // 1. Spectating must not write spectator token into player storage AND must not let stale WELCOME(b=0,t=50,paused=false) overwrite /catchup(b=1,t=0,paused=true)
    const specState = await client.connect(CLIENT_TEST_FIXTURES.roomId, { spectator: true });
    expect(specState.role).toBe('spectator');
    expect(tokenStore.has(CLIENT_TEST_FIXTURES.roomId)).toBe(false);
    expect(specState.branchId).toBe(1);
    expect(specState.serverTick).toBe(0);
    expect(specState.paused).toBe(true);
    expect(specState.pausedBySlot).toBe(1);
    expect(wired.host.getTelemetry()?.paused).toBe(true);

    // 2. Player join stores player token; subsequent spectator join must NOT send player token or overwrite it
    client.disconnect();
    const hostState = await client.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(hostState.role).toBe('host');
    expect(tokenStore.get(CLIENT_TEST_FIXTURES.roomId)).toBe('aa'.repeat(32));

    client.disconnect();
    await client.connect(CLIENT_TEST_FIXTURES.roomId, { spectator: true });
    expect(joinPayloads[2]?.['sessionToken']).toBeUndefined();
    expect(tokenStore.get(CLIENT_TEST_FIXTURES.roomId)).toBe('aa'.repeat(32));

    client.dispose();
    wired.host.dispose();
  });
});
