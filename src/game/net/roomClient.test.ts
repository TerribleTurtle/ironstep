import { describe, expect, it } from 'vitest';
import { WorkerHost } from '../../engine/runtime/workerHost.ts';
import type { WorkerLike } from '../../engine/runtime/workerHost.ts';
import { WorkerRuntime } from '../../engine/runtime/workerRuntime.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from '../../engine/runtime/workerRuntime.ts';
import { writeSwarmConfigLE } from '../sim/codec.ts';
import {
  BUILDING_PYLON,
  BUILDING_WALL,
  MATCH_STATUS_ACTIVE,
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
  encodeServerRemoteBranchFrame,
  encodeServerTickFrame,
  encodeServerWelcomeFrame,
} from './protocol.ts';
import type { JoinRoomResponse } from './protocol.ts';
import { RoomClient } from './roomClient.ts';
import type { RoomSocketHandlers } from './roomClient.ts';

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
