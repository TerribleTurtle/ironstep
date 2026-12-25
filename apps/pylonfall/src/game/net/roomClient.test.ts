import { describe, expect, it } from 'vitest';
import { WorkerHost } from '@terribleturtles/ironstep/runtime';
import type { WorkerLike } from '@terribleturtles/ironstep/runtime';
import { WorkerRuntime } from '@terribleturtles/ironstep/runtime';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from '@terribleturtles/ironstep/runtime';
import { writeSwarmConfigLE } from '../sim/codec.ts';
import { runHeadlessSwmrReplay } from '../sim/replay.ts';
import {
  BUILDING_PYLON,
  BUILDING_WALL,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_STATUS_ACTIVE,
  PRESET_LARGE,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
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
  TabTokenLease,
  TickJitterBuffer,
  fingerprintRoomToken,
  formatDisconnectReason,
  toWebSocketOrigin,
} from '@terribleturtles/ironstep/net';
import type {
  CreateRtcPeerConnectionFn,
  RoomSocketConnection,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from '@terribleturtles/ironstep/net';
import {
  CLOSE_REASON_SUPERSEDED,
  bytesToHex,
} from '@terribleturtles/ironstep/protocol';
import {
  PYLON_PROTOCOL_CODEC,
  encodeServerPeerCursorFrame,
} from './protocol.ts';
import type {
  CatchupTickEntry,
  ClientCursorPayload,
  JoinRoomRequest,
  JoinRoomResponse,
} from './protocol.ts';
import { RoomClient } from './roomClient.ts';
import type {
  PlacementFlashEvent,
  RoomSimHost,
  RoomSimTelemetryView,
  RoomSocketHandlers,
  TabBroadcastChannel,
} from './roomClient.ts';
import { RoomOverlays } from './roomOverlays.ts';

const decodeClientWsFrame: typeof PYLON_PROTOCOL_CODEC.decodeClientWsFrame = (
  bytes,
  config,
) => PYLON_PROTOCOL_CODEC.decodeClientWsFrame(bytes, config);

const {
  encodeCatchupBundle,
  encodeServerHashCheckFrame,
  encodeServerLobbyConfigFrame,
  encodeServerLobbyStateFrame,
  encodeServerPauseStateFrame,
  encodeServerPendingCommandsFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRoomResetFrame,
  encodeServerSafeSpotFrame,
  encodeServerTickFrame,
  encodeServerWelcomeFrame,
} = PYLON_PROTOCOL_CODEC;

const CLIENT_TEST_FIXTURES = {
  roomId: 'unit-relay-01',
  seed: 7777,
  sessionToken: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
} as const;

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label = 'condition',
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for [${label}]`);
}

async function flushAsyncTurns(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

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
            root: rootHash,
            slots: [rootHash, rootHash, rootHash, rootHash, rootHash],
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
            root: rootHash,
            slots: [rootHash, rootHash, rootHash, rootHash, rootHash],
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
      await waitUntil(() => instances.length === 1, 'FakeBrowserWebSocket created');
      await flushAsyncTurns();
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

      // Wait for both 50ms jitter ticks to drain cleanly
      await waitUntil(
        () =>
          liveHost.getTelemetry()?.tick === 2 &&
          liveClient.getPendingBlueprints().length === 0,
        '2-tick jitter drain to tick 2',
      );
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
            root: rootHash,
            slots: [rootHash, rootHash, rootHash, rootHash, rootHash],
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
    await waitUntil(
      () => guestSent.filter((f) => f[0] === 0x0a).length >= 2,
      'trailing cursor throttle flush',
    );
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
    await waitUntil(
      () =>
        guestWired.host.getTelemetry()?.tick === 2 &&
        guestClient.getPendingBlueprints().length === 0,
      'guest 2-tick jitter drain to tick 2',
    );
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
    await waitUntil(
      () =>
        guestWired.host.getTelemetry()?.branchId === 4 &&
        guestWired.host.getTelemetry()?.tick === 2,
      'post-reset branch 4 jitter drain to tick 2',
    );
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

  it('clears and tags latestHashes with (branchId, tick) so WS_S2C_HASH_CHECK never reports stale hashes across async Worker branch, reset, or tick-0 catchup transitions', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);

    // Async RoomSimHost mock simulating real Web Worker postMessage latency (telemetry/frame lag behind RoomClient calls)
    let sessionId = 0;
    let workerBranchId = 0;
    let workerTick = 0;
    let minReplayableTick = 0;
    let maxRecordedTick = 0;
    let workerPaused = true;
    const pendingWorkerTasks: Array<() => void> = [];
    let clientRef: RoomClient | null = null;

    const makeHashes = (seedTag: number): {
      readonly root: number;
      readonly slots: readonly [number, number, number, number, number];
    } => {
      const h = seedTag >>> 0;
      return {
        root: h,
        slots: [h, h, h, h, h],
      };
    };

    const asyncHost: RoomSimHost = {
      init() {
        sessionId += 1;
        const sid = sessionId;
        workerBranchId = 0;
        workerTick = 0;
        minReplayableTick = 0;
        maxRecordedTick = 0;
        // Resolve initial hydration gate synchronously on init, just like tick-0 init before pushRemoteCatchup
        clientRef?.notifySimFrame(
          sid,
          0,
          0,
          makeHashes(0x1000),
          MATCH_STATUS_ACTIVE,
        );
        return sid;
      },
      initFromSnapshot(_seed, _cfg, opts) {
        sessionId += 1;
        const sid = sessionId;
        workerBranchId = opts.branchId ?? 0;
        workerTick = opts.snapshotTick;
        minReplayableTick = opts.snapshotTick;
        maxRecordedTick = opts.snapshotTick;
        clientRef?.notifySimFrame(
          sid,
          workerTick,
          workerBranchId,
          makeHashes(opts.expectedRootHash),
          MATCH_STATUS_ACTIVE,
        );
        return sid;
      },
      setPaused(p) {
        workerPaused = p;
      },
      pushRemoteTick(bId, tick) {
        const sid = sessionId;
        pendingWorkerTasks.push(() => {
          workerBranchId = bId;
          workerTick = tick;
          if (tick > maxRecordedTick) maxRecordedTick = tick;
          clientRef?.notifySimFrame(
            sid,
            tick,
            bId,
            makeHashes(0x2000 + bId * 100 + tick),
            MATCH_STATUS_ACTIVE,
          );
        });
      },
      pushRemoteCatchup(bId, entries) {
        const sid = sessionId;
        const lastTick = entries[entries.length - 1]?.tick ?? workerTick;
        pendingWorkerTasks.push(() => {
          workerBranchId = bId;
          workerTick = lastTick;
          if (lastTick > maxRecordedTick) maxRecordedTick = lastTick;
          clientRef?.notifySimFrame(
            sid,
            lastTick,
            bId,
            makeHashes(0x3000 + bId * 100 + lastTick),
            MATCH_STATUS_ACTIVE,
          );
        });
      },
      pushRemoteBranch(bId, targetTick, pause) {
        const sid = sessionId;
        pendingWorkerTasks.push(() => {
          workerBranchId = bId;
          workerTick = targetTick;
          maxRecordedTick = targetTick;
          if (pause !== undefined) workerPaused = pause;
          clientRef?.notifySimFrame(
            sid,
            targetTick,
            bId,
            makeHashes(0x4000 + bId * 100 + targetTick),
            MATCH_STATUS_ACTIVE,
          );
        });
      },
      async exportState() {
        return {
          sessionId,
          requestId: 1,
          tick: workerTick,
          branchId: workerBranchId,
          minReplayableTick,
          maxRecordedTick,
          hashes: makeHashes(0x5000 + workerTick),
          snapshot: new Uint8Array(16),
        };
      },
      getTelemetry(): RoomSimTelemetryView {
        return {
          sessionId,
          tick: workerTick,
          minReplayableTick,
          maxRecordedTick,
          branchId: workerBranchId,
          paused: workerPaused,
          clockMode: 'remote',
        };
      },
    };

    const sentFrames: Uint8Array[] = [];
    const socketBox: { current: RoomSocketHandlers | null } = { current: null };
    const cmd1 = createPlaceBuildingCmd(1, 0, 1, 35, 40, BUILDING_WALL);
    const { commandsBlob: blob1 } = encodeServerTickFrame(0, 1, [cmd1], config);

    const client = new RoomClient(asyncHost, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      heartbeatIntervalTicks: 1000,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: CLIENT_TEST_FIXTURES.roomId,
            slot: 2,
            playerUid: 'uid-2',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'guest',
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 15,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        const catchup = encodeCatchupBundle({
          simVersion: SIM_VERSION,
          seed: CLIENT_TEST_FIXTURES.seed,
          config,
          branchId: 0,
          currentTick: 15,
          paused: true,
          matchStatus: MATCH_STATUS_ACTIVE,
          snapshot: null,
          tickCommands: [{ tick: 1, commandsBlob: blob1 }],
          safeSpots: [],
        });
        return new Response(new Uint8Array(catchup), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        socketBox.current = handlers;
        handlers.onOpen();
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

    // 1. Tick-0 catchup hydration: init() resolved at tick 0 (hash 0x1000), while pushRemoteCatchup(0, 1..15) is still queued in Worker!
    await client.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(client.getState().appliedTick).toBe(15);
    expect(pendingWorkerTasks.length).toBe(1);

    // Server asks for hashCheck(branchId=0, tick=15) BEFORE Worker finished stepping 1..15 -> MUST NOT send tick-0 hash 0x1000!
    socketBox.current?.onMessage(encodeServerHashCheckFrame(0, 15));
    expect(sentFrames.filter((f) => f[0] === 0x02)).toHaveLength(0);

    // Flush Worker catchup -> Worker delivers verified (branchId=0, tick=15, hash=0x300f)
    pendingWorkerTasks.shift()?.();
    socketBox.current?.onMessage(encodeServerHashCheckFrame(0, 15));
    const hbAfterCatchup = sentFrames.filter((f) => f[0] === 0x02);
    expect(hbAfterCatchup).toHaveLength(1);
    const decodedHb1 = decodeClientWsFrame(hbAfterCatchup[0] ?? new Uint8Array());
    expect(decodedHb1).toMatchObject({
      type: 'heartbeat',
      branchId: 0,
      tick: 15,
    });
    if (decodedHb1.type === 'heartbeat') {
      expect(decodedHb1.hashes.root).toBe(0x3000 + 15);
    }
    sentFrames.length = 0;

    // 2. Rewind via remoteBranch(branchId=1, targetTick=10): before Worker processes pushRemoteBranch, hashCheck(1, 10) MUST NOT send stale branch-0 hash!
    socketBox.current?.onMessage(
      encodeServerRemoteBranchFrame({
        paused: true,
        actorSlot: 1,
        branchId: 1,
        targetTick: 10,
      }),
    );
    expect(pendingWorkerTasks.length).toBe(1);
    socketBox.current?.onMessage(encodeServerHashCheckFrame(1, 10));
    expect(sentFrames.filter((f) => f[0] === 0x02)).toHaveLength(0);

    // Flush Worker branch -> now hashCheck(1, 10) answers with exact branch-1 tick-10 hash (0x4000 + 100 + 10)
    pendingWorkerTasks.shift()?.();
    socketBox.current?.onMessage(encodeServerHashCheckFrame(1, 10));
    const hbAfterBranch = sentFrames.filter((f) => f[0] === 0x02);
    expect(hbAfterBranch).toHaveLength(1);
    const decodedHb2 = decodeClientWsFrame(hbAfterBranch[0] ?? new Uint8Array());
    if (decodedHb2.type === 'heartbeat') {
      expect(decodedHb2.hashes.root).toBe(0x4000 + 100 + 10);
    }
    sentFrames.length = 0;

    // 3. Host roomReset(branchId=2, seed=9999): init() emits (branchId=0, tick=0) while pushRemoteBranch(2, 0) is still queued -> hashCheck(2, 0) MUST NOT answer prematurely!
    socketBox.current?.onMessage(
      encodeServerRoomResetFrame({
        actorSlot: 1,
        paused: true,
        seed: 9999,
        branchId: 2,
        config,
      }),
    );
    expect(pendingWorkerTasks.length).toBe(1);
    socketBox.current?.onMessage(encodeServerHashCheckFrame(2, 0));
    expect(sentFrames.filter((f) => f[0] === 0x02)).toHaveLength(0);

    pendingWorkerTasks.shift()?.();
    socketBox.current?.onMessage(encodeServerHashCheckFrame(2, 0));
    expect(sentFrames.filter((f) => f[0] === 0x02)).toHaveLength(1);

    client.dispose();
  });

  it('guards superseded connect() and rewind re-hydration catch paths by connectionEpoch and clears all session/overlay state on hydration failure', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const hub = new FakeBroadcastHub();
    const tokenRoomA = 'aaaa0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab';
    const tokenRoomB = 'bbbb0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab';
    const tokenStore = new Map<string, string>([
      ['room-alpha', tokenRoomA],
      ['room-beta', tokenRoomB],
    ]);

    const roomACatchupBox: { current: ((err: Error) => void) | null } = {
      current: null,
    };
    const roomBCatchupBox: { current: ((res: Response) => void) | null } = {
      current: null,
    };
    const socketsByUrl = new Map<string, RoomSocketHandlers>();

    const wired1 = createWiredClientHost();
    const errorsSeen: string[] = [];
    const client = new RoomClient(wired1.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      tabProbeTimeoutMs: 20,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (id) => tokenStore.get(id) ?? null,
      writeStoredToken: (id, tok) => {
        tokenStore.set(id, tok);
      },
      onError: (msg) => {
        errorsSeen.push(msg);
      },
      fetchFn: async (url) => {
        if (url.includes('/room-alpha/join')) {
          const resp: JoinRoomResponse = {
            roomId: 'room-alpha',
            slot: 1,
            playerUid: 'uid-a',
            sessionToken: tokenRoomA,
            role: 'host',
            simVersion: SIM_VERSION,
            seed: 1001,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        if (url.includes('/room-alpha/catchup')) {
          return new Promise<Response>((_resolve, reject) => {
            roomACatchupBox.current = reject;
          });
        }
        if (url.includes('/room-beta/join')) {
          const resp: JoinRoomResponse = {
            roomId: 'room-beta',
            slot: 1,
            playerUid: 'uid-b',
            sessionToken: tokenRoomB,
            role: 'host',
            simVersion: SIM_VERSION,
            seed: 2002,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        return new Promise<Response>((resolve) => {
          roomBCatchupBox.current = resolve;
        });
      },
      openSocketFn: (wsUrl, _protocols, handlers) => {
        socketsByUrl.set(wsUrl, handlers);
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
    wired1.attachClient(client);

    // 1. Start connect('room-alpha') (epoch 1), wait until it stalls in /catchup, then supersede with connect('room-beta') (epoch 2)
    const connectAlphaPromise = client.connect('room-alpha');
    await waitUntil(() => roomACatchupBox.current !== null, 'room-alpha stalled in /catchup');
    expect(roomACatchupBox.current).not.toBeNull();

    const connectBetaPromise = client.connect('room-beta');
    await waitUntil(() => roomBCatchupBox.current !== null, 'room-beta stalled in /catchup');
    expect(roomBCatchupBox.current).not.toBeNull();

    // Buffer a live tick 1 frame on room-beta while room-beta is hydrating
    const cmdBeta1 = createPlaceBuildingCmd(1, 0, 1, 35, 40, BUILDING_WALL);
    socketsByUrl
      .get('ws://relay.local/api/rooms/room-beta/ws')
      ?.onMessage(encodeServerTickFrame(0, 1, [cmdBeta1], config).frame);

    // Now reject superseded epoch 1 ('room-alpha')! It MUST NOT clobber room-beta's hydrating flag, preHydrationFrames, or token lease!
    roomACatchupBox.current?.(new Error('alpha catchup aborted'));
    await expect(connectAlphaPromise).rejects.toThrow(/alpha catchup aborted/);
    expect(client.getState().phase).toBe('connecting');
    expect(client.getState().roomId).toBe('room-beta');
    expect(errorsSeen).toEqual([]);

    // Verify room-beta's tokenRoomB lease is STILL claimed across BroadcastChannel!
    const dupJoinTokens: Array<string | undefined> = [];
    const wiredDup = createWiredClientHost();
    const dupClient = new RoomClient(wiredDup.host, {
      baseOrigin: 'http://relay.local',
      tabProbeTimeoutMs: 20,
      createTabChannel: (name) => hub.createChannel(name),
      readStoredToken: (id) => tokenStore.get(id) ?? null,
      fetchFn: async (url, init) => {
        if (url.endsWith('/join')) {
          const body: unknown = JSON.parse(String(init?.body ?? '{}'));
          const tok =
            typeof body === 'object' &&
            body !== null &&
            typeof Reflect.get(body, 'sessionToken') === 'string'
              ? String(Reflect.get(body, 'sessionToken'))
              : undefined;
          dupJoinTokens.push(tok);
          return new Response('room full', { status: 409 });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    wiredDup.attachClient(dupClient);
    await expect(dupClient.connect('room-beta')).rejects.toThrow(/409/);
    expect(dupJoinTokens).toEqual([undefined]);
    dupClient.dispose();
    wiredDup.host.dispose();

    // Complete room-beta catchup -> buffered tick 1 must still replay cleanly to tick 1!
    const betaBundle = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: 2002,
      config,
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });
    roomBCatchupBox.current?.(
      new Response(new Uint8Array(betaBundle), { status: 200 }),
    );
    const betaState = await connectBetaPromise;
    expect(betaState.phase).toBe('connected');
    expect(wired1.host.getTelemetry()?.tick).toBe(1);

    // 2. Failed hydration on current epoch must increment connectionEpoch so async close/in-flight frames
    //    never overwrite lastError, double-fire onError, or leak slot/role/cursors into phase='error'!
    const failErrors: string[] = [];
    let asyncCloseDelivered = false;
    const failWiring = createWiredClientHost();
    const failClient = new RoomClient(failWiring.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      onError: (msg) => {
        failErrors.push(msg);
      },
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: 'room-hydration-fail',
            slot: 1,
            playerUid: 'uid-leak-check',
            sessionToken: tokenRoomA,
            role: 'host',
            simVersion: SIM_VERSION,
            seed: 3003,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 10,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        return new Response('catchup exploded', { status: 500 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        handlers.onOpen();
        // Server pushes welcome before /catchup fails
        handlers.onMessage(
          encodeServerWelcomeFrame({
            slot: 1,
            role: 'host',
            paused: true,
            pausedBySlot: 1,
            matchStatus: MATCH_STATUS_ACTIVE,
            connectedMask: 0b11,
            uploaderSlot: 1,
            seed: 3003,
            branchId: 0,
            currentTick: 10,
            config,
          }),
        );
        return {
          send() {
            // no-op
          },
          close(code = 1000, reason = '') {
            // Simulate browser WebSocket delivering an in-flight frame + async CloseEvent during close handshake
            queueMicrotask(() => {
              handlers.onMessage(
                encodeServerPeerCursorFrame({
                  slot: 2,
                  tool: 'place',
                  buildingId: BUILDING_PYLON,
                  tileX: 18,
                  tileY: 18,
                }),
              );
              handlers.onClose(code, reason);
              asyncCloseDelivered = true;
            });
          },
        };
      },
    });
    failWiring.attachClient(failClient);
    await expect(failClient.connect('room-hydration-fail')).rejects.toThrow(/500/);
    await waitUntil(() => asyncCloseDelivered, 'async close microtask delivered');
    await flushAsyncTurns();
    const failedState = failClient.getState();
    expect(failedState.phase).toBe('error');
    expect(failedState.roomId).toBe('room-hydration-fail');
    expect(failedState.lastError).toMatch(/500/);
    expect(failErrors).toHaveLength(1);
    expect(failErrors[0]).toMatch(/500/);
    expect(failedState.slot).toBe(0);
    expect(failedState.role).toBeNull();
    expect(failedState.playerUid).toBeNull();
    expect(failedState.connectedMask).toBe(0);
    expect(failedState.uploaderSlot).toBe(0);
    expect(failedState.pausedBySlot).toBe(0);
    expect(failedState.players).toEqual([]);
    expect(failedState.spectatorCount).toBe(0);
    expect(failedState.rewindProposal).toBeNull();
    expect(failClient.getTeammateCursors()).toEqual([]);
    expect(failClient.getPendingBlueprints()).toEqual([]);
    failClient.dispose();
    failWiring.host.dispose();

    // 3. Late-joiner rewind re-hydration catch path must respect connectionEpoch after disconnect()
    const refSim = createSwarmSim();
    refSim.init(4004, config);
    for (let t = 1; t <= 12; t++) {
      refSim.step(t, []);
    }
    const snap12 = refSim.serialize();
    const root12 = refSim.hash().root;

    let catchupCallCount = 0;
    const rewindCatchupBox: { current: ((err: Error) => void) | null } = {
      current: null,
    };
    const rewindErrors: string[] = [];
    const rewindSocketBox: { current: RoomSocketHandlers | null } = { current: null };
    const rewindWired = createWiredClientHost();
    const rewindClient = new RoomClient(rewindWired.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      onError: (msg) => {
        rewindErrors.push(msg);
      },
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: 'room-rewind-epoch',
            slot: 2,
            playerUid: 'uid-r2',
            sessionToken: tokenRoomB,
            role: 'guest',
            simVersion: SIM_VERSION,
            seed: 4004,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 12,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        catchupCallCount += 1;
        if (catchupCallCount === 1) {
          const initialCatchup = encodeCatchupBundle({
            simVersion: SIM_VERSION,
            seed: 4004,
            config,
            branchId: 0,
            currentTick: 12,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
            snapshot: {
              tick: 12,
              branchId: 0,
              rootHash: root12,
              stateBlob: snap12,
            },
            tickCommands: [],
            safeSpots: [],
          });
          return new Response(new Uint8Array(initialCatchup), { status: 200 });
        }
        return new Promise<Response>((_resolve, reject) => {
          rewindCatchupBox.current = reject;
        });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        rewindSocketBox.current = handlers;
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
    rewindWired.attachClient(rewindClient);
    await rewindClient.connect('room-rewind-epoch');
    expect(rewindClient.getState().hydratedSnapshotTick).toBe(12);

    // Rewind to tick 4 (< minReplayableTick 12) -> starts async catchup #2, then client disconnects before catchup #2 rejects!
    rewindSocketBox.current?.onMessage(
      encodeServerRemoteBranchFrame({
        paused: true,
        actorSlot: 1,
        branchId: 1,
        targetTick: 4,
      }),
    );
    expect(rewindCatchupBox.current).not.toBeNull();
    rewindClient.disconnect();
    rewindCatchupBox.current?.(new Error('network gone after disconnect'));
    await flushAsyncTurns(12);

    expect(rewindClient.getState().phase).toBe('disconnected');
    expect(rewindClient.getState().lastError).toBeNull();
    expect(rewindErrors).toEqual([]);

    rewindClient.dispose();
    rewindWired.host.dispose();
    client.dispose();
    wired1.host.dispose();
  });

  it('ignores stale pendingCommands (frame.tick <= appliedTick), deduplicates safeSpotId, and clears overlays on failed mid-catchup close', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const socketBox: { current: RoomSocketHandlers | null } = { current: null };
    const wired = createWiredClientHost();

    const client = new RoomClient(wired.host, {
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
            currentTick: 10,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
          };
          return Response.json(resp);
        }
        const catchup = encodeCatchupBundle({
          simVersion: SIM_VERSION,
          seed: CLIENT_TEST_FIXTURES.seed,
          config,
          branchId: 0,
          currentTick: 10,
          paused: true,
          matchStatus: MATCH_STATUS_ACTIVE,
          snapshot: null,
          tickCommands: [],
          safeSpots: [
            {
              id: 42,
              branchId: 0,
              tick: 8,
              reason: 'disconnect:slot-2',
              createdAt: 123456,
            },
          ],
        });
        return new Response(new Uint8Array(catchup), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        socketBox.current = handlers;
        handlers.onOpen();
        // Also send a peerCursor frame to verify clean overlay state handling
        handlers.onMessage(
          encodeServerPeerCursorFrame({
            slot: 2,
            tool: 'place',
            buildingId: BUILDING_PYLON,
            tileX: 20,
            tileY: 20,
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

    await client.connect(CLIENT_TEST_FIXTURES.roomId);
    expect(client.getState().appliedTick).toBe(10);
    expect(client.getState().latestSafeSpots).toHaveLength(1);

    // 1. Stale pendingCommands with frame.tick <= appliedTick (9 and 10) must be ignored!
    const staleCmd9 = createPlaceBuildingCmd(9, 0, 2, 30, 30, BUILDING_WALL);
    const staleCmd10 = createPlaceBuildingCmd(10, 0, 2, 31, 30, BUILDING_WALL);
    socketBox.current?.onMessage(
      encodeServerPendingCommandsFrame(
        { branchId: 0, tick: 9, commands: [staleCmd9] },
        config,
      ),
    );
    socketBox.current?.onMessage(
      encodeServerPendingCommandsFrame(
        { branchId: 0, tick: 10, commands: [staleCmd10] },
        config,
      ),
    );
    expect(client.getPendingBlueprints()).toEqual([]);

    // Current pendingCommands for targetTick = appliedTick + 1 (11) IS applied
    const freshCmd11 = createPlaceBuildingCmd(11, 0, 2, 32, 30, BUILDING_PYLON);
    socketBox.current?.onMessage(
      encodeServerPendingCommandsFrame(
        { branchId: 0, tick: 11, commands: [freshCmd11] },
        config,
      ),
    );
    expect(client.getPendingBlueprints()).toHaveLength(1);
    expect(client.getPendingBlueprints()[0]?.tileX).toBe(32);

    // 2. Duplicate safeSpotId (42, already hydrated from /catchup) is deduplicated; new safeSpotId (43) is prepended
    socketBox.current?.onMessage(
      encodeServerSafeSpotFrame({
        disconnectedSlot: 2,
        safeSpotId: 42,
        branchId: 0,
        tick: 8,
      }),
    );
    socketBox.current?.onMessage(
      encodeServerSafeSpotFrame({
        disconnectedSlot: 2,
        safeSpotId: 42,
        branchId: 0,
        tick: 8,
      }),
    );
    expect(client.getState().latestSafeSpots).toHaveLength(1);
    expect(client.getState().latestSafeSpots[0]?.createdAt).toBe(123456);

    socketBox.current?.onMessage(
      encodeServerSafeSpotFrame({
        disconnectedSlot: 2,
        safeSpotId: 43,
        branchId: 0,
        tick: 10,
      }),
    );
    expect(client.getState().latestSafeSpots.map((s) => s.id)).toEqual([43, 42]);

    // 3. Socket closing while HTTP /catchup is still in flight must reject connect() into phase='error' instead of resolving connected with null socket
    const delayedCatchupBox: { current: ((res: Response) => void) | null } = {
      current: null,
    };
    const midCatchupHandlersBox: { current: RoomSocketHandlers | null } = {
      current: null,
    };
    const midWired = createWiredClientHost();
    const midClient = new RoomClient(midWired.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          const resp: JoinRoomResponse = {
            roomId: 'room-mid-close',
            slot: 1,
            playerUid: 'uid-mid',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            role: 'host',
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
        return new Promise<Response>((resolve) => {
          delayedCatchupBox.current = resolve;
        });
      },
      openSocketFn: (_wsUrl, _protocols, handlers) => {
        midCatchupHandlersBox.current = handlers;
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
    midWired.attachClient(midClient);

    const midConnectPromise = midClient.connect('room-mid-close');
    await waitUntil(() => delayedCatchupBox.current !== null, 'mid-close catchup pending');
    expect(delayedCatchupBox.current).not.toBeNull();
    midCatchupHandlersBox.current?.onClose(1006, '');
    const okCatchup = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: CLIENT_TEST_FIXTURES.seed,
      config,
      branchId: 0,
      currentTick: 0,
      paused: true,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });
    delayedCatchupBox.current?.(
      new Response(new Uint8Array(okCatchup), { status: 200 }),
    );
    await expect(midConnectPromise).rejects.toThrow(/1006/);
    expect(midClient.getState().phase).toBe('error');
    expect(midClient.isConnected()).toBe(false);
    expect(midClient.getState().slot).toBe(0);
    midClient.dispose();
    midWired.host.dispose();

    client.dispose();
    wired.host.dispose();
  });

  it('tracks lobby state, encodes sendLobbyReady/sendLobbyConfig/sendLobbyStart/sendReturnToLobby, and enforces host/guest/spectator guards', async () => {
    const baseConfig = Object.freeze({
      ...createCompetitiveConfig(STANDARD_CONFIG, {
        playerCount: 3,
        mapLayoutId: MAP_LAYOUT_CANYON,
      }),
      rulesFlags: RULE_FLAG_ALLOW_DEBUG_COMMANDS,
    });

    const connectWithRole = async (
      role: 'host' | 'guest' | 'spectator',
      slot: number,
    ) => {
      const wired = createWiredClientHost();
      const sentFrames: Uint8Array[] = [];
      const socketBox: { current: RoomSocketHandlers | null } = { current: null };
      const sessionConfigs: Array<{ readonly seed: number; readonly config: SwarmSimConfig }> =
        [];

      const client = new RoomClient(wired.host, {
        baseOrigin: 'http://relay.local',
        jitterBufferTicks: 0,
        autoUploadSnapshots: false,
        onSessionConfig: (seed, config) => {
          sessionConfigs.push({ seed, config });
        },
        fetchFn: async (url) => {
          if (url.endsWith('/join')) {
            const resp: JoinRoomResponse = {
              roomId: 'lobby-unit-room',
              slot,
              playerUid: `uid-${role}`,
              sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
              role,
              simVersion: SIM_VERSION,
              seed: CLIENT_TEST_FIXTURES.seed,
              configHex: bytesToHex(writeSwarmConfigLE(baseConfig)),
              branchId: 0,
              currentTick: 0,
              paused: true,
              matchStatus: MATCH_STATUS_ACTIVE,
              inLobby: true,
            };
            return Response.json(resp);
          }
          const bundle = encodeCatchupBundle({
            simVersion: SIM_VERSION,
            seed: CLIENT_TEST_FIXTURES.seed,
            config: baseConfig,
            branchId: 0,
            currentTick: 0,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
            snapshot: null,
            tickCommands: [],
            safeSpots: [],
          });
          return new Response(new Uint8Array(bundle), { status: 200 });
        },
        openSocketFn: (_wsUrl, _protocols, handlers) => {
          socketBox.current = handlers;
          handlers.onOpen();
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
      wired.attachClient(client);
      await client.connect('lobby-unit-room', {
        waitingRoom: true,
        ...(role === 'spectator' ? { spectator: true } : {}),
      });
      return { wired, client, sentFrames, socketBox, sessionConfigs };
    };

    const hostRig = await connectWithRole('host', 1);
    const guestRig = await connectWithRole('guest', 2);
    const specRig = await connectWithRole('spectator', 0);

    try {
      expect(hostRig.client.getState().lobby.inLobby).toBe(true);
      expect(guestRig.client.getState().lobby.inLobby).toBe(true);
      expect(specRig.client.getState().lobby.inLobby).toBe(true);

      // Pause & returnToLobby blocked while inLobby
      expect(hostRig.client.sendPause(false)).toBe(false);
      expect(hostRig.client.sendReturnToLobby()).toBe(false);

      // Host & Guest can sendLobbyReady; Spectator cannot
      expect(hostRig.client.sendLobbyReady(true)).toBe(true);
      expect(decodeClientWsFrame(hostRig.sentFrames[0] ?? new Uint8Array())).toEqual({
        type: 'lobbyReady',
        branchId: 0,
        ready: true,
      });
      expect(guestRig.client.sendLobbyReady(true)).toBe(true);
      expect(decodeClientWsFrame(guestRig.sentFrames[0] ?? new Uint8Array())).toEqual({
        type: 'lobbyReady',
        branchId: 0,
        ready: true,
      });
      expect(specRig.client.sendLobbyReady(true)).toBe(false);

      // Host sendLobbyConfig validates playerCount (2..8), preserves rulesFlags, and encodes WS_C2S_LOBBY_CONFIG
      expect(
        hostRig.client.sendLobbyConfig({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          playerCount: 1,
          seed: 4242,
        }),
      ).toBe(false);
      expect(
        hostRig.client.sendLobbyConfig({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          playerCount: 9,
          seed: 4242,
        }),
      ).toBe(false);
      expect(
        hostRig.client.sendLobbyConfig({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          playerCount: 5,
          seed: 4242,
        }),
      ).toBe(true);
      const decodedLobbyCfg = decodeClientWsFrame(
        hostRig.sentFrames[1] ?? new Uint8Array(),
      );
      expect(decodedLobbyCfg.type).toBe('lobbyConfig');
      if (decodedLobbyCfg.type === 'lobbyConfig') {
        expect(decodedLobbyCfg.seed).toBe(4242);
        expect(decodedLobbyCfg.config.presetId).toBe(PRESET_LARGE);
        expect(decodedLobbyCfg.config.mapLayoutId).toBe(MAP_LAYOUT_OPEN);
        expect(decodedLobbyCfg.config.playerCount).toBe(5);
        expect(decodedLobbyCfg.config.rulesFlags).toBe(RULE_FLAG_ALLOW_DEBUG_COMMANDS);
      }

      // Guest & Spectator blocked from sendLobbyConfig and sendLobbyStart
      expect(
        guestRig.client.sendLobbyConfig({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          playerCount: 4,
          seed: 4242,
        }),
      ).toBe(false);
      expect(guestRig.client.sendLobbyStart()).toBe(false);
      expect(
        specRig.client.sendLobbyConfig({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          playerCount: 4,
          seed: 4242,
        }),
      ).toBe(false);
      expect(specRig.client.sendLobbyStart()).toBe(false);

      // Server lobbyState & lobbyConfig frames update client state cleanly
      const updatedCfg = createCompetitiveConfig(STANDARD_CONFIG, {
        playerCount: 4,
        mapLayoutId: MAP_LAYOUT_OPEN,
      });
      guestRig.socketBox.current?.onMessage(
        encodeServerLobbyConfigFrame({
          actorSlot: 1,
          branchId: 0,
          seed: 9001,
          config: updatedCfg,
        }),
      );
      expect(guestRig.client.getState().seed).toBe(9001);
      expect(guestRig.client.getState().config.playerCount).toBe(4);
      expect(guestRig.client.getState().config.mapLayoutId).toBe(MAP_LAYOUT_OPEN);
      expect(guestRig.sessionConfigs.at(-1)?.seed).toBe(9001);

      guestRig.socketBox.current?.onMessage(
        encodeServerLobbyStateFrame({
          branchId: 0,
          inLobby: true,
          readyMask: 0b11,
          countdownMs: 5000,
        }),
      );
      expect(guestRig.client.getState().lobby.readyMask).toBe(0b11);
      expect(guestRig.client.getState().lobby.countdownMs).toBe(5000);
      expect(guestRig.client.getState().lobby.countdownSyncedAtMs).toBeGreaterThan(0);

      // Host sendLobbyStart encodes WS_C2S_LOBBY_START
      expect(hostRig.client.sendLobbyStart()).toBe(true);
      expect(decodeClientWsFrame(hostRig.sentFrames[2] ?? new Uint8Array())).toEqual({
        type: 'lobbyStart',
        branchId: 0,
      });

      // Server transitions inLobby -> false -> now Host can sendReturnToLobby, Guests/Spectators still blocked
      hostRig.socketBox.current?.onMessage(
        encodeServerLobbyStateFrame({
          branchId: 0,
          inLobby: false,
          readyMask: 0,
          countdownMs: 0,
        }),
      );
      guestRig.socketBox.current?.onMessage(
        encodeServerLobbyStateFrame({
          branchId: 0,
          inLobby: false,
          readyMask: 0,
          countdownMs: 0,
        }),
      );
      specRig.socketBox.current?.onMessage(
        encodeServerLobbyStateFrame({
          branchId: 0,
          inLobby: false,
          readyMask: 0,
          countdownMs: 0,
        }),
      );
      expect(hostRig.client.getState().lobby.inLobby).toBe(false);
      expect(hostRig.client.sendLobbyReady(true)).toBe(false);
      expect(hostRig.client.sendLobbyStart()).toBe(false);
      expect(guestRig.client.sendReturnToLobby()).toBe(false);
      expect(specRig.client.sendReturnToLobby()).toBe(false);
      expect(hostRig.client.sendReturnToLobby()).toBe(true);
      expect(decodeClientWsFrame(hostRig.sentFrames[3] ?? new Uint8Array())).toEqual({
        type: 'returnToLobby',
        branchId: 0,
      });
    } finally {
      hostRig.client.dispose();
      hostRig.wired.host.dispose();
      guestRig.client.dispose();
      guestRig.wired.host.dispose();
      specRig.client.dispose();
      specRig.wired.host.dispose();
    }
  });
});

describe('RoomClient extracted helpers (TabTokenLease, TickJitterBuffer, browserSocket, RoomOverlays)', () => {
  it('cancels TabTokenLease.probe immediately when isCancelled turns true synchronously during postMessage', async () => {
    let cancelled = false;
    const syncChannel: TabBroadcastChannel = {
      postMessage() {
        cancelled = true;
      },
      addEventListener() {
        // no-op
      },
      removeEventListener() {
        // no-op
      },
      close() {
        // no-op
      },
    };

    const lease = new TabTokenLease({
      createTabChannel: () => syncChannel,
      tabProbeTimeoutMs: 5_000,
      tabId: 'tab-sync-cancel',
    });

    const start = performance.now();
    const claimed = await lease.probe(
      CLIENT_TEST_FIXTURES.roomId,
      CLIENT_TEST_FIXTURES.sessionToken,
      () => cancelled,
    );
    const elapsedMs = performance.now() - start;

    expect(claimed).toBe(false);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(
      fingerprintRoomToken('room-a', CLIENT_TEST_FIXTURES.sessionToken),
    ).not.toBe(
      fingerprintRoomToken('room-b', CLIENT_TEST_FIXTURES.sessionToken),
    );
    lease.dispose();
  });

  it('formats browserSocket disconnect reasons via CLOSE_REASON_SUPERSEDED and converts HTTP origins to WS origins', () => {
    expect(
      formatDisconnectReason('alpha', 1000, CLOSE_REASON_SUPERSEDED),
    ).toBe('Disconnected: this room seat was opened in another tab or window.');
    expect(formatDisconnectReason('alpha', 1008, 'Room full')).toBe(
      'Disconnected: Room full',
    );
    expect(formatDisconnectReason('alpha', 1006, '')).toBe(
      'Disconnected from room "alpha" (code 1006).',
    );
    expect(formatDisconnectReason(null, 1006, '')).toBe(
      'Disconnected from room (code 1006).',
    );
    expect(toWebSocketOrigin('https://pylonfall.example')).toBe(
      'wss://pylonfall.example',
    );
    expect(toWebSocketOrigin('http://localhost:5173')).toBe(
      'ws://localhost:5173',
    );
    expect(toWebSocketOrigin('wss://already-ws.example')).toBe(
      'wss://already-ws.example',
    );
  });

  it('drains TickJitterBuffer bursts, flushAll single/batch modes, and ignores stale ticks', () => {
    const singles: CatchupTickEntry[] = [];
    const batches: Array<readonly CatchupTickEntry[]> = [];
    const jitter = new TickJitterBuffer<SwarmCommand>(2, {
      isDisposed: () => false,
      onDrainSingle: (entry) => {
        singles.push(entry);
      },
      onDrainBatch: (entries) => {
        batches.push(entries);
      },
    });

    // Stale tick <= appliedTick (5) ignored
    jitter.enqueue(5, [], 5, false);
    jitter.flushAll();
    expect(singles).toEqual([]);
    expect(batches).toEqual([]);

    // Cushion priming + burst > cushion + 2 triggers batch excess drain
    for (let t = 6; t <= 10; t++) {
      jitter.enqueue(t, [], 5, false);
    }
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((e) => e.tick)).toEqual([6, 7, 8]);

    // Flush remaining 2 ticks as a batch
    jitter.flushAll();
    expect(batches).toHaveLength(2);
    expect(batches[1]?.map((e) => e.tick)).toEqual([9, 10]);

    // Single queued tick flushes through onDrainSingle
    jitter.enqueue(11, [], 10, false);
    jitter.flushAll();
    expect(singles.map((e) => e.tick)).toEqual([11]);

    // Clearing pending timer/queue discards undrained entries cleanly
    jitter.enqueue(12, [], 11, false);
    jitter.enqueue(13, [], 11, false);
    jitter.clear();
    jitter.flushAll();
    expect(singles.map((e) => e.tick)).toEqual([11]);
    expect(batches).toHaveLength(2);
  });

  it('handles RoomOverlays paused remove cancellation, expiry pruning, and display-name refreshes', () => {
    const dispatched: ClientCursorPayload[] = [];
    let slot2Name = 'Player 2';
    const overlays = new RoomOverlays({
      cursorThrottleMs: 0,
      resolvePlayerName: (slot) => (slot === 2 ? slot2Name : `Player ${slot}`),
      dispatchCursorFrame: (payload) => {
        dispatched.push(payload);
        return true;
      },
    });

    // Paused place followed by paused remove on same tile cancels the local paused place blueprint
    overlays.recordLocalTileAction('place', 12, 14, BUILDING_PYLON, 2, true, 10);
    expect(overlays.getPendingBlueprints()).toHaveLength(1);
    overlays.recordLocalTileAction('remove', 12, 14, BUILDING_WALL, 2, true, 10);
    expect(overlays.getPendingBlueprints()).toHaveLength(0);

    // Live blueprint expires at expiresAtTick while paused blueprint persists
    overlays.recordLocalTileAction('place', 15, 16, BUILDING_WALL, 2, false, 10);
    overlays.recordLocalTileAction('place', 16, 16, BUILDING_PYLON, 2, true, 10);
    overlays.applyPeerCursor(
      {
        slot: 2,
        tool: 'place',
        buildingId: BUILDING_PYLON,
        tileX: 20,
        tileY: 21,
      },
      1,
      80,
      80,
    );

    slot2Name = 'Vanguard';
    overlays.refreshDisplayNames();
    expect(overlays.getPendingBlueprints().every((bp) => bp.plannerName === 'Vanguard')).toBe(
      true,
    );
    expect(overlays.getTeammateCursors()[0]?.displayName).toBe('Vanguard');

    const liveExpiry = overlays.getPendingBlueprints()[0]?.expiresAtTick ?? 0;
    overlays.pruneExpiredBlueprints(liveExpiry);
    expect(overlays.getPendingBlueprints()).toHaveLength(1);
    expect(overlays.getPendingBlueprints()[0]?.paused).toBe(true);

    // Cursor hover sends immediate frame when throttle is 0 and skips identical tile/tool
    expect(overlays.sendCursorHover(10, 11, 'place', BUILDING_WALL, 80, 80)).toBe(true);
    expect(overlays.sendCursorHover(10, 11, 'place', BUILDING_WALL, 80, 80)).toBe(false);
    expect(dispatched).toHaveLength(1);

    // Early P2P teammate input hints render immediate ghosts and clear on drained canonical ticks
    const hintCmd = createPlaceBuildingCmd(25, 1, 2, 30, 31, BUILDING_PYLON);
    overlays.applyPeerInputHints(2, 25, [hintCmd], 1, 22);
    expect(overlays.getPendingBlueprints()).toHaveLength(2);
    expect(
      overlays.getPendingBlueprints().some(
        (bp) => bp.tileX === 30 && bp.tileY === 31 && bp.playerId === 2 && !bp.paused,
      ),
    ).toBe(true);
    overlays.handleDrainedTickCommands([hintCmd]);
    expect(
      overlays.getPendingBlueprints().some((bp) => bp.tileX === 30 && bp.tileY === 31),
    ).toBe(false);

    overlays.clearAll();
  });

  it('isolates and caps RoomOverlays P2P hints so remote peers never overwrite local or other teammates pending blueprints', () => {
    const overlays = new RoomOverlays({
      cursorThrottleMs: 0,
      resolvePlayerName: (slot) => `Player ${slot}`,
      dispatchCursorFrame: () => true,
    });

    // 1. Local player (slot 1) records both a live blueprint at (10, 10) and a paused blueprint at (11, 11)
    overlays.recordLocalTileAction('place', 10, 10, BUILDING_PYLON, 1, false, 20);
    overlays.recordLocalTileAction('place', 11, 11, BUILDING_PYLON, 1, true, 20);

    // Remote peer (slot 2) sends P2P hints targeting (10, 10) and (11, 11) -> MUST NOT overwrite local blueprints!
    overlays.applyPeerInputHints(
      2,
      22,
      [
        createPlaceBuildingCmd(22, 0, 2, 10, 10, BUILDING_WALL),
        createPlaceBuildingCmd(22, 1, 2, 11, 11, BUILDING_WALL),
      ],
      1,
      20,
    );
    expect(
      overlays.getPendingBlueprints().find((bp) => bp.tileX === 10 && bp.tileY === 10),
    ).toMatchObject({ playerId: 1, buildingId: BUILDING_PYLON, paused: false });
    expect(
      overlays.getPendingBlueprints().find((bp) => bp.tileX === 11 && bp.tileY === 11),
    ).toMatchObject({ playerId: 1, buildingId: BUILDING_PYLON, paused: true });

    // 2. Slot 2 hints (14, 14); Slot 3 attempts to overwrite (14, 14) -> isolated per peer (Slot 2 retained),
    //    while Slot 2 CAN update its own (14, 14) hint!
    overlays.applyPeerInputHints(
      2,
      22,
      [createPlaceBuildingCmd(22, 0, 2, 14, 14, BUILDING_WALL)],
      1,
      20,
    );
    overlays.applyPeerInputHints(
      3,
      22,
      [createPlaceBuildingCmd(22, 0, 3, 14, 14, BUILDING_PYLON)],
      1,
      20,
    );
    expect(
      overlays.getPendingBlueprints().find((bp) => bp.tileX === 14 && bp.tileY === 14),
    ).toMatchObject({ playerId: 2, buildingId: BUILDING_WALL });

    // 3. Out-of-window hints (stale <= appliedTick or far-future > appliedTick + lead window) MUST be rejected
    overlays.applyPeerInputHints(
      2,
      20,
      [createPlaceBuildingCmd(20, 0, 2, 40, 40, BUILDING_WALL)],
      1,
      20,
    );
    overlays.applyPeerInputHints(
      2,
      50000,
      [createPlaceBuildingCmd(50000, 0, 2, 41, 41, BUILDING_WALL)],
      1,
      20,
    );
    expect(
      overlays
        .getPendingBlueprints()
        .some((bp) => (bp.tileX === 40 && bp.tileY === 40) || (bp.tileX === 41 && bp.tileY === 41)),
    ).toBe(false);

    // 4. Flooding 100 distinct tiles from Slot 2 caps Slot 2's blueprints without evicting Slot 1's blueprints!
    const floodCmds = Array.from({ length: 100 }, (_, idx) =>
      createPlaceBuildingCmd(22, idx, 2, 50 + (idx % 20), 50 + Math.floor(idx / 20), BUILDING_WALL),
    );
    overlays.applyPeerInputHints(2, 22, floodCmds, 1, 20);
    const slot2Blueprints = overlays
      .getPendingBlueprints()
      .filter((bp) => bp.playerId === 2);
    expect(slot2Blueprints.length).toBeGreaterThan(0);
    expect(slot2Blueprints.length).toBeLessThanOrEqual(32);
    expect(
      overlays.getPendingBlueprints().filter((bp) => bp.playerId === 1),
    ).toHaveLength(2);

    overlays.clearAll();
  });
});

describe('RoomClient Wave 3B Lockstep+P2P (custom CURSOR, early ghosts, spectator/5-8P clamp, .swmr replay)', () => {
  function createFakeP2pFactory(): CreateRtcPeerConnectionFn {
    const allPcs: FakePc[] = [];
    let nextId = 1;

    class FakeDc implements RtcDataChannelLike {
      public readonly label: string;
      public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
      public binaryType = 'arraybuffer';
      public onopen: (() => void) | null = null;
      public onclose: (() => void) | null = null;
      public onerror: ((event: unknown) => void) | null = null;
      public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
      public peer: FakeDc | null = null;

      public constructor(label: string) {
        this.label = label;
      }

      public open(): void {
        if (this.readyState !== 'connecting') return;
        this.readyState = 'open';
        this.onopen?.();
      }

      public send(data: Uint8Array): void {
        if (this.readyState !== 'open' || this.peer === null || this.peer.readyState !== 'open') {
          return;
        }
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        this.peer.onmessage?.({ data: copy });
      }

      public close(): void {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        this.onclose?.();
        const other = this.peer;
        this.peer = null;
        if (other !== null && other.readyState !== 'closed') {
          other.peer = null;
          other.readyState = 'closed';
          other.onclose?.();
        }
      }
    }

    class FakePc implements RtcPeerConnectionLike {
      public readonly id: number;
      public connectionState = 'new';
      public iceConnectionState = 'new';
      public signalingState = 'stable';
      public onicecandidate:
        | ((event: { readonly candidate: RtcIceCandidateLike | null }) => void)
        | null = null;
      public ondatachannel: ((event: { readonly channel: RtcDataChannelLike }) => void) | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public dc: FakeDc | null = null;
      public closed = false;

      public constructor(id: number) {
        this.id = id;
        allPcs.push(this);
      }

      public createDataChannel(label: string): RtcDataChannelLike {
        const ch = new FakeDc(label);
        this.dc = ch;
        return ch;
      }

      public async createOffer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'offer', sdp: `offer:${this.id}` };
      }

      public async createAnswer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'answer', sdp: `answer:${this.id}` };
      }

      public async setLocalDescription(): Promise<void> {}

      public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
        if (desc.type === 'answer') {
          const remoteId = Number.parseInt(desc.sdp.split(':')[1] ?? '0', 10);
          const remote = allPcs.find((p) => p.id === remoteId);
          if (remote !== undefined && this.dc !== null && !this.closed && !remote.closed) {
            const rdc = new FakeDc(this.dc.label);
            remote.dc = rdc;
            this.dc.peer = rdc;
            rdc.peer = this.dc;
            remote.ondatachannel?.({ channel: rdc });
            this.dc.open();
            rdc.open();
          }
        }
      }

      public async addIceCandidate(): Promise<void> {}

      public close(): void {
        this.closed = true;
        this.dc?.close();
      }
    }

    return () => new FakePc(nextId++);
  }

  it('routes CURSOR over P2P with 0 WS cursor frames when covered, feeds onPeerInputHint ghosts, falls back on spectators, and exports verifiable .swmr', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const seed = 9191;
    const createPc = createFakeP2pFactory();
    const sockets = new Map<number, RoomSocketHandlers>();
    let wsCursorFramesSent = 0;

    const clientRefs: { 1?: RoomClient; 2?: RoomClient } = {};
    const w1 = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        clientRefs[1]?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          { root: rootHash, slots: [rootHash, rootHash, rootHash, rootHash, rootHash] },
          MATCH_STATUS_ACTIVE,
        );
      },
    });
    const w2 = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        clientRefs[2]?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          { root: rootHash, slots: [rootHash, rootHash, rootHash, rootHash, rootHash] },
          MATCH_STATUS_ACTIVE,
        );
      },
    });

    const catchupBytes = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed,
      config,
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    const makeFetch = (slot: 1 | 2) => async (url: string) => {
      if (url.endsWith('/join')) {
        const resp: JoinRoomResponse = {
          roomId: 'pf-p2p-unit',
          slot,
          playerUid: `uid-${slot}`,
          sessionToken: `${slot}`.repeat(64),
          role: slot === 1 ? 'host' : 'guest',
          simVersion: SIM_VERSION,
          seed,
          configHex: bytesToHex(writeSwarmConfigLE(config)),
          branchId: 0,
          currentTick: 0,
          paused: false,
          matchStatus: MATCH_STATUS_ACTIVE,
        };
        return Response.json(resp);
      }
      return new Response(new Uint8Array(catchupBytes), { status: 200 });
    };

    const makeSocket = (slot: 1 | 2) => async (
      _wsUrl: string,
      _protocols: readonly string[],
      handlers: RoomSocketHandlers,
    ): Promise<RoomSocketConnection> => {
      sockets.set(slot, handlers);
      handlers.onOpen();
      return {
        send(data) {
          if (typeof data === 'string') return;
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          const decoded = decodeClientWsFrame(bytes, config);
          if (decoded.type === 'rtcSignal') {
            sockets.get(decoded.toSlot)?.onMessage(
              PYLON_PROTOCOL_CODEC.encodeServerRtcSignalFrame({
                branchId: decoded.branchId,
                fromSlot: slot,
                signalKind: decoded.signalKind,
                payload: decoded.payload,
              }),
            );
          } else if (decoded.type === 'cursor') {
            wsCursorFramesSent++;
          }
        },
        close() {
          sockets.delete(slot);
        },
      };
    };

    const c1 = new RoomClient(w1.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      cursorThrottleMs: 0,
      p2p: { enabled: false, createPeerConnection: createPc },
      fetchFn: makeFetch(1),
      openSocketFn: makeSocket(1),
    });
    const c2 = new RoomClient(w2.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      cursorThrottleMs: 0,
      p2p: { enabled: false, createPeerConnection: createPc },
      fetchFn: makeFetch(2),
      openSocketFn: makeSocket(2),
    });
    clientRefs[1] = c1;
    clientRefs[2] = c2;

    expect(c1.isP2pEnabled()).toBe(false);
    await c1.connect('pf-p2p-unit');
    await c2.connect('pf-p2p-unit');

    sockets.get(1)?.onMessage(
      encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed,
        branchId: 0,
        currentTick: 0,
        config,
      }),
    );
    sockets.get(2)?.onMessage(
      encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed,
        branchId: 0,
        currentTick: 0,
        config,
      }),
    );
    await flushAsyncTurns();

    // Opt in on both peers -> full P2P coverage established
    c1.setP2pEnabled(true);
    c2.setP2pEnabled(true);
    await flushAsyncTurns(16);
    expect(c1.hasFullP2pCoverage()).toBe(true);
    expect(c2.hasFullP2pCoverage()).toBe(true);

    // 1. P2P custom CURSOR: 0 WS cursor frames sent, Guest receives teammate cursor directly over P2P!
    wsCursorFramesSent = 0;
    expect(c1.sendCursorHover(18, 22, 'place', BUILDING_PYLON)).toBe(true);
    await flushAsyncTurns();
    expect(wsCursorFramesSent).toBe(0);
    expect(c2.getTeammateCursors()).toHaveLength(1);
    expect(c2.getTeammateCursors()[0]).toMatchObject({
      slot: 1,
      tool: 'place',
      buildingId: BUILDING_PYLON,
      tileX: 18,
      tileY: 22,
    });

    // 2. Early teammate ghost via onPeerInputHint -> RoomOverlays, cleared once canonical WS tick drains!
    expect(c1.sendTileAction('place', 34, 40, BUILDING_WALL)).toBe(true);
    await flushAsyncTurns();
    expect(
      c2.getPendingBlueprints().some(
        (bp) => bp.tileX === 34 && bp.tileY === 40 && bp.playerId === 1 && !bp.paused,
      ),
    ).toBe(true);

    const placeCmd = createPlaceBuildingCmd(1, 0, 1, 34, 40, BUILDING_WALL);
    const tick1 = encodeServerTickFrame(0, 1, [placeCmd], config).frame;
    sockets.get(1)?.onMessage(tick1);
    sockets.get(2)?.onMessage(tick1);
    await flushAsyncTurns();
    expect(
      c2.getPendingBlueprints().some((bp) => bp.tileX === 34 && bp.tileY === 40),
    ).toBe(false);

    // 3. When a spectator joins, hasFullP2pCoverage() drops to false and CURSOR falls back to WS
    sockets.get(1)?.onMessage(
      encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 2,
        spectatorCount: 1,
        players: [
          { slot: 1, role: 'host', connected: true, displayName: 'Atlas' },
          { slot: 2, role: 'guest', connected: true, displayName: 'Lyra' },
        ],
      }),
    );
    await flushAsyncTurns();
    expect(c1.hasFullP2pCoverage()).toBe(false);
    expect(c1.sendCursorHover(19, 23, 'place', BUILDING_WALL)).toBe(true);
    expect(wsCursorFramesSent).toBe(1);

    // 4. Export .swmr replay and verify bit-exact headless replay!
    const exported = await c1.exportFullSwmrReplay();
    const verified = runHeadlessSwmrReplay(exported.bytes);
    expect(verified.rootHashMatches).toBe(true);

    c1.dispose();
    c2.dispose();
    w1.host.dispose();
    w2.host.dispose();
  });

  it('auto-clamps 5-8P rooms to WS Relay even when P2P is opted in', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 5);
    const seed = 5555;
    const createPc = createFakeP2pFactory();
    const sockets = new Map<number, RoomSocketHandlers>();
    let c1Ref: RoomClient | null = null;
    const w1 = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        c1Ref?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          { root: rootHash, slots: [rootHash, rootHash, rootHash, rootHash, rootHash] },
          MATCH_STATUS_ACTIVE,
        );
      },
    });
    const catchupBytes = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed,
      config,
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    const c1 = new RoomClient(w1.host, {
      baseOrigin: 'http://relay.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      p2p: { enabled: true, createPeerConnection: createPc },
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'pf-5p-clamp',
            slot: 1,
            playerUid: 'uid-1',
            sessionToken: '1'.repeat(64),
            role: 'host',
            simVersion: SIM_VERSION,
            seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
          });
        }
        return new Response(new Uint8Array(catchupBytes), { status: 200 });
      },
      openSocketFn: async (_wsUrl, _protocols, handlers) => {
        sockets.set(1, handlers);
        handlers.onOpen();
        return {
          send() {},
          close() {
            sockets.delete(1);
          },
        };
      },
    });
    c1Ref = c1;

    await c1.connect('pf-5p-clamp');
    sockets.get(1)?.onMessage(
      encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed,
        branchId: 0,
        currentTick: 0,
        config,
      }),
    );
    await flushAsyncTurns();
    expect(c1.hasFullP2pCoverage()).toBe(false);
    expect(c1.getPeerLinkStates().every((p) => p.transport === 'relay')).toBe(true);

    c1.dispose();
    w1.host.dispose();

    // RoomOverlays.clearPeerPendingBlueprints purges only the demoted peer's live hint ghosts
    const overlays = new RoomOverlays({
      resolvePlayerName: (s) => `P${s}`,
      dispatchCursorFrame: () => false,
    });
    overlays.recordLocalTileAction('place', 10, 10, BUILDING_PYLON, 1, false, 5);
    overlays.applyPeerInputHints(
      2,
      7,
      [createPlaceBuildingCmd(7, 0, 2, 12, 12, BUILDING_WALL)],
      1,
      5,
    );
    overlays.applyPeerInputHints(
      3,
      7,
      [createPlaceBuildingCmd(7, 0, 3, 14, 14, BUILDING_WALL)],
      1,
      5,
    );
    expect(overlays.getPendingBlueprints()).toHaveLength(3);
    overlays.clearPeerPendingBlueprints(3);
    expect(overlays.getPendingBlueprints().map((bp) => bp.playerId)).toEqual([1, 2]);
  });

  it('does not record a local pending blueprint ghost when sendCommands returns false (e.g. in waiting-room lobby)', async () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const seed = CLIENT_TEST_FIXTURES.seed;
    const catchupBytes = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed,
      config,
      branchId: 0,
      currentTick: 0,
      paused: true,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    const sockets = new Map<number, RoomSocketHandlers>();
    let clientRef: RoomClient | null = null;
    const w = createInMemoryWorkerHost({
      onFrame(tick, branchId, sessionId, rootHash) {
        clientRef?.notifySimFrame(
          sessionId,
          tick,
          branchId,
          {
            root: rootHash,
            slots: [rootHash, rootHash, rootHash, rootHash, rootHash],
          },
          MATCH_STATUS_ACTIVE,
        );
      },
    });

    const client = new RoomClient(w.host, {
      baseOrigin: 'http://pylonfall.test',
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'pf-lobby-no-ghost',
            slot: 1,
            role: 'host',
            playerUid: 'uid-1',
            sessionToken: CLIENT_TEST_FIXTURES.sessionToken,
            simVersion: SIM_VERSION,
            seed,
            configHex: bytesToHex(writeSwarmConfigLE(config)),
            branchId: 0,
            currentTick: 0,
            paused: true,
            matchStatus: MATCH_STATUS_ACTIVE,
            inLobby: true,
          });
        }
        return new Response(new Uint8Array(catchupBytes), { status: 200 });
      },
      openSocketFn: async (_wsUrl, _protocols, handlers) => {
        sockets.set(1, handlers);
        queueMicrotask(() => {
          handlers.onOpen();
          handlers.onMessage(
            encodeServerWelcomeFrame({
              slot: 1,
              role: 'host',
              paused: true,
              matchStatus: MATCH_STATUS_ACTIVE,
              connectedMask: 0b01,
              uploaderSlot: 1,
              seed,
              branchId: 0,
              currentTick: 0,
              config,
            }),
          );
          handlers.onMessage(
            encodeServerLobbyStateFrame({
              branchId: 0,
              inLobby: true,
              readyMask: 0,
              countdownMs: 0,
            }),
          );
        });
        return {
          send() {},
          close() {
            sockets.delete(1);
          },
        };
      },
    });
    clientRef = client;

    await client.connect('pf-lobby-no-ghost', { waitingRoom: true, playerCount: 2 });
    expect(client.getState().lobby.inLobby).toBe(true);
    expect(client.sendTileAction('place', 36, 40, BUILDING_PYLON)).toBe(false);
    expect(client.getPendingBlueprints()).toEqual([]);

    client.dispose();
    w.host.dispose();
  });
});
