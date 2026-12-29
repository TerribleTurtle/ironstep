import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  bytesToHex,
  resolveLockstepTickIntervals,
} from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/directSimHost.ts';
import { stepReplayTicks } from '../sim/replayCodec.ts';
import type { PeerLinkState } from '../sim/types.ts';
import {
  ARENA_PROTOCOL,
  ARENA_REPLAY_CODEC,
  ArenaSim,
  CUSTOM_C2S_PING,
  CUSTOM_S2C_PONG,
  createInMemoryHost,
  encodeArenaConfig,
} from '../../test/helpers/lockstepClientHarness.ts';
import type {
  ArenaCommand,
  ArenaConfig,
  ArenaCustomS2C,
  ArenaSlotLabel,
} from '../../test/helpers/lockstepClientHarness.ts';
import {
  LockstepClient,
  createLockstepHostBridge,
} from './index.ts';
import type {
  LockstepClientAdapter,
  RollbackSimHost,
  RoomSocketConnection,
  RoomSocketHandlers,
} from './index.ts';

describe('LockstepClient core lifecycle, 60 Hz framing, peer roster & periodic snapshots', () => {
  it('hydrates 9-byte length-prefixed catch-up v3, scales heartbeats/snapshots to 60 Hz (120/900), routes custom frames, and exports verifiable generic replays', async () => {
    expect(resolveLockstepTickIntervals(60)).toEqual({
      heartbeatIntervalTicks: 120,
      metaPersistIntervalTicks: 600,
      snapshotUploadIntervalTicks: 900,
    });

    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 1200,
      maxPlayers: 2,
      turbo: true,
    };
    const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const sentFrames: Uint8Array[] = [];
    const socketRig: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const receivedCustomPongs: number[] = [];

    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      tabChannelName: 'arena.tabs.v1',
      tabMessagePrefix: 'ar',
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      { readonly sessionToken?: string },
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;

    const { host, dispose: disposeHost } = createInMemoryHost(
      (sessionId, tick, branchId, hashes) => {
        clientRef?.notifySimFrame(sessionId, tick, branchId, hashes, 0);
      },
    );

    const catchupBytes = ARENA_PROTOCOL.encodeCatchupBundle({
      simVersion: '1.0.0',
      seed: 9001,
      config: arenaCfg,
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: 0,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    const client = new LockstepClient(host, adapter, {
      baseOrigin: 'http://arena.test',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'arena-60hz',
            slot: 1,
            playerUid: 'uid-host',
            sessionToken: token,
            role: 'host',
            simVersion: '1.0.0',
            seed: 9001,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: 0,
          });
        }
        const copy = new Uint8Array(catchupBytes.byteLength);
        copy.set(catchupBytes);
        return new Response(copy.buffer, { status: 200 });
      },
      openSocketFn: async (
        _wsUrl,
        protocols,
        handlers,
      ): Promise<RoomSocketConnection> => {
        expect(protocols[0]).toBe('arena.v1');
        socketRig.handlers = handlers;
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
      onCustomServerFrame: (frame) => {
        if (frame.type === 'pongTag') {
          receivedCustomPongs.push(frame.tag);
        }
      },
    });
    clientRef = client;

    const connected = await client.connect('arena-60hz');
    expect(connected.phase).toBe('connected');
    expect(connected.config).toEqual(arenaCfg);

    const activeHandlers = socketRig.handlers;
    if (activeHandlers === null) {
      throw new Error('Expected openSocketFn to capture RoomSocketHandlers');
    }

    // Deliver 9-byte length-prefixed WS_S2C_WELCOME and 120 authoritative 60 Hz ticks
    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b01,
        uploaderSlot: 1,
        seed: 9001,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );

    for (let t = 1; t <= 120; t++) {
      const cmds: ArenaCommand[] =
        t === 1
          ? [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 3, dy: -2 }]
          : [];
      const { frame } = ARENA_PROTOCOL.encodeServerTickFrame(0, t, cmds, arenaCfg);
      activeHandlers.onMessage(frame);
    }

    // At 60 Hz, tick 40 must NOT emit a 20 Hz heartbeat; first periodic heartbeat fires at tick 120 (2 s * 60 Hz)!
    const heartbeats = sentFrames
      .map((raw) => ARENA_PROTOCOL.decodeClientWsFrame(raw, arenaCfg))
      .filter((f) => f.type === 'heartbeat');
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0]?.tick).toBe(120);

    // Custom C2S & S2C extension frames round-trip cleanly
    const pingFrame = new Uint8Array([CUSTOM_C2S_PING, 0x34, 0x12]);
    expect(client.sendCustomHostFrame(pingFrame)).toBe(true);
    expect(
      ARENA_PROTOCOL.decodeClientWsFrame(
        sentFrames[sentFrames.length - 1] ?? new Uint8Array(),
        arenaCfg,
      ),
    ).toEqual({ type: 'pingTag', tag: 0x1234 });

    activeHandlers.onMessage(new Uint8Array([CUSTOM_S2C_PONG, 0x78, 0x56]));
    expect(receivedCustomPongs).toEqual([0x5678]);

    // Export length-prefixed generic replay and verify deterministic rootHash via stepReplayTicks
    const exportedReplay = await client.exportFullReplay();
    expect(exportedReplay.tick).toBe(120);
    expect(exportedReplay.usedCatchupHistory).toBe(false);

    const decodedReplay = ARENA_REPLAY_CODEC.decode(exportedReplay.bytes);
    expect(decodedReplay.config).toEqual(arenaCfg);
    expect(decodedReplay.commands).toEqual([
      { tick: 1, seq: 0, playerId: 1, kind: 1, dx: 3, dy: -2 },
    ]);

    const verifySim = new ArenaSim();
    stepReplayTicks(verifySim, decodedReplay);
    expect(verifySim.hash().root).toBe(decodedReplay.claimedRootHash);
    expect(verifySim.getPosition()).toEqual({ x: 6, y: -4 });

    client.dispose();
    disposeHost();
  });

  it('transitions previously tracked peer slots to disconnected when dropped from players and connectedMask', async () => {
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
    const peerChanges: PeerLinkState[] = [];
    const bridge = createLockstepHostBridge();
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      onPeerLinkStateChange: (changed) => peerChanges.push(changed),
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'peer-drop-test',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'c'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 77,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 77,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', connected: true, displayName: 'P1' },
                { slot: 2, role: 'guest', connected: true, displayName: 'P2' },
              ],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    bridge.attach(client);
    await client.connect('peer-drop-test');

    // Initial welcome shows both slots 1 & 2 connected
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 77,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.connected).toBe(true);
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.status).toBe('nominal');

    // Player directory drops slot 2 from players AND roster mask clears slot 2
    peerChanges.length = 0;
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 1,
        players: [{ slot: 1, role: 'host', connected: true, displayName: 'P1' }],
        spectatorCount: 0,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerPeerRosterFrame({
        connectedMask: 0b01,
        uploaderSlot: 1,
        playerCount: 1,
        branchId: 0,
        currentTick: 0,
      }),
    );

    const slot2State = client.getPeerLinkStates().find((p) => p.slot === 2);
    expect(slot2State?.connected).toBe(false);
    expect(slot2State?.status).toBe('disconnected');
    expect(
      peerChanges.some((p) => p.slot === 2 && !p.connected && p.status === 'disconnected'),
    ).toBe(true);

    client.dispose();
    host.dispose();
  });

  it('catches periodic snapshot upload rejections and re-checks uploaderSlot on deferred retries', async () => {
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
    const baseHost = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });

    let exportMode: 'reject' | 'defer' | 'resolve' = 'reject';
    const deferredBox: {
      resolve: ((v: Awaited<ReturnType<typeof baseHost.exportState>>) => void) | null;
    } = { resolve: null };
    let exportCalls = 0;
    const wrappedHost: RollbackSimHost<ArenaConfig, ArenaCommand> = {
      init: (seed, cfg, opts) => baseHost.init(seed, cfg, opts),
      initFromSnapshot: (seed, cfg, opts) =>
        baseHost.initFromSnapshot(seed, cfg, opts),
      enqueue: (cmd) => baseHost.enqueue(cmd),
      enqueueBatch: (cmds) => baseHost.enqueueBatch(cmds),
      pushRemoteTick: (b, t, c, o) => baseHost.pushRemoteTick(b, t, c, o),
      pushRemoteCatchup: (b, e) => baseHost.pushRemoteCatchup(b, e),
      pushPeerInputHints: (b, s, e) => baseHost.pushPeerInputHints(b, s, e),
      clearPeerInputHints: (b, s) => baseHost.clearPeerInputHints(b, s),
      setInputDelay: (d) => baseHost.setInputDelay(d),
      pushRemoteBranch: (b, t, p) => baseHost.pushRemoteBranch(b, t, p),
      setPaused: (p) => baseHost.setPaused(p),
      setClockDilation: (r) => baseHost.setClockDilation(r),
      getTelemetry: () => baseHost.getTelemetry(),
      exportState: async (opts) => {
        exportCalls += 1;
        if (exportMode === 'reject') {
          throw new Error('transient export failure');
        }
        if (exportMode === 'defer') {
          return await new Promise((resolve) => {
            deferredBox.resolve = resolve;
          });
        }
        return await baseHost.exportState(opts);
      },
    };

    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const sentFrames: Uint8Array[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const client = new LockstepClient(wrappedHost, adapter, {
      jitterBufferTicks: 0,
      autoUploadSnapshots: true,
      snapshotUploadIntervalTicks: 10,
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'upload-guard',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'e'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 99,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 99,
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
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (data instanceof Uint8Array) sentFrames.push(data);
          },
          close() {},
        };
      },
    });
    bridge.attach(client);

    try {
      await client.connect('upload-guard');
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerWelcomeFrame({
          slot: 1,
          role: 'host',
          paused: false,
          matchStatus: 0,
          connectedMask: 0b11,
          uploaderSlot: 1,
          seed: 99,
          branchId: 0,
          currentTick: 0,
          config: arenaCfg,
        }),
      );

      // 1. Periodic upload at tick 10 rejects -> MUST NOT produce unhandledRejection
      for (let t = 1; t <= 10; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
      expect(exportCalls).toBe(1);
      expect(unhandled).toEqual([]);

      // 2. Start an in-flight upload at tick 20, request a deferred retry at tick 30,
      //    then lose uploaderSlot to slot 2 BEFORE the in-flight upload finishes ->
      //    deferred retry MUST NOT execute!
      exportMode = 'defer';
      for (let t = 11; t <= 20; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }
      expect(exportCalls).toBe(2);
      for (let t = 21; t <= 30; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }
      // Switch uploaderSlot away from slot 1 to slot 2
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerPeerRosterFrame({
          connectedMask: 0b11,
          uploaderSlot: 2,
          playerCount: 2,
          branchId: 0,
          currentTick: 30,
        }),
      );
      exportMode = 'resolve';
      const release = deferredBox.resolve;
      expect(release).not.toBeNull();
      const snapVal = await baseHost.exportState();
      release?.(snapVal);
      await new Promise((r) => setTimeout(r, 25));

      // No third exportState() call should have fired for deferred retry after losing uploaderSlot
      expect(exportCalls).toBe(2);
      // Verify tick 31 also does not trigger a stale deferred upload
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerTickFrame(0, 31, [], arenaCfg).frame,
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(exportCalls).toBe(2);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      client.dispose();
      baseHost.dispose();
    }
  });
});
