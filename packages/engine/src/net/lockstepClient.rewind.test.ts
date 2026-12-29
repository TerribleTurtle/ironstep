import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  bytesToHex,
} from '../protocol/index.ts';
import type { RoomBugBundle } from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/directSimHost.ts';
import { createStateDigest } from '../sim/hash.ts';
import {
  ARENA_CMD_STREAM,
  ARENA_PROTOCOL,
  ARENA_REPLAY_CODEC,
  ArenaSim,
  CUSTOM_C2S_PING,
  createInMemoryHost,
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
  createLockstepHostBridge,
} from './index.ts';
import type {
  ClientDiagnosticBugBundle,
  LockstepClientAdapter,
  RoomSocketConnection,
  RoomSocketHandlers,
  RtcDataChannelLike,
  RtcPeerConnectionLike,
} from './index.ts';

describe('LockstepClient rewind, rollback spoofing guards, desync diagnostics & Bearer auth', () => {
  it('auto-freezes the first ClientDiagnosticBugBundle in the background on desyncAlert before disconnect/reset clears local state', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 400,
      maxPlayers: 2,
      turbo: false,
    };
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
      { readonly seed?: number },
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const { host, dispose: disposeHost } = createInMemoryHost(
      (sessionId, tick, branchId, hashes) => {
        clientRef?.notifySimFrame(sessionId, tick, branchId, hashes, 0);
      },
    );
    const socketRig: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const bugBundleResolvers: Array<(res: Response) => void> = [];
    let bugBundleFetchCount = 0;

    const serverBugBundle: RoomBugBundle<ArenaSlotLabel> = {
      roomId: 'arena-desync-freeze',
      simVersion: '1.0.0',
      seed: 555,
      configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
      branchId: 0,
      currentTick: 3,
      replayStreamHex: bytesToHex(
        ARENA_CMD_STREAM.encodeReplayCommandStream(
          [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 2, dy: 1 }],
          arenaCfg,
        ),
      ),
      desync: {
        branchId: 0,
        tick: 3,
        slotA: 1,
        slotB: 2,
        subsystem: 'motion',
        hashesA: createStateDigest(1, 2, 3, 4, 5),
        hashesB: createStateDigest(9, 2, 3, 4, 5),
      },
      safeSpots: [],
    };

    const frozenCallbacks: ClientDiagnosticBugBundle<ArenaSlotLabel>[] = [];
    const client = new LockstepClient<
      ArenaConfig,
      ArenaCommand,
      { readonly seed?: number },
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    >(host, adapter, {
      baseOrigin: 'https://arena.example.test',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      onDesyncBundleFrozen: (bundle) => {
        frozenCallbacks.push(bundle);
      },
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return Response.json({
            roomId: 'arena-desync-freeze',
            slot: 1,
            playerUid: 'uid-freeze-1',
            sessionToken: 'c'.repeat(32),
            role: 'host',
            simVersion: '1.0.0',
            seed: 555,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
          });
        }
        if (input.includes('/catchup')) {
          const bytes = ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 555,
            config: arenaCfg,
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            snapshot: null,
            tickCommands: [],
            safeSpots: [],
          });
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          return new Response(copy.buffer, {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          });
        }
        if (input.endsWith('/bug-bundle')) {
          bugBundleFetchCount += 1;
          return await new Promise<Response>((resolve) => {
            bugBundleResolvers.push(resolve);
          });
        }
        throw new Error(`Unexpected fetch URL: ${input}`);
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        socketRig.handlers = handlers;
        handlers.onOpen();
        const conn: RoomSocketConnection = {
          send() {
            // no-op
          },
          close() {
            // no-op
          },
        };
        return conn;
      },
    });
    clientRef = client;

    await client.connect('arena-desync-freeze');
    const activeHandlers = socketRig.handlers;
    expect(activeHandlers).not.toBeNull();
    if (activeHandlers === null) return;

    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 555,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );

    const tick3Digest = createStateDigest(11, 22, 33, 44, 55);
    const tick4Digest = createStateDigest(66, 77, 88, 99, 100);
    client.notifyConfirmedTick(1, 3, 0, tick3Digest, LOCKSTEP_MATCH_ACTIVE);
    client.notifyConfirmedTick(1, 4, 0, tick4Digest, LOCKSTEP_MATCH_ACTIVE);

    // Trigger first desyncAlert targeting tick 3, then a duplicate alert (must NOT trigger a 2nd fetch)
    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 3,
        slotA: 1,
        slotB: 2,
        subsystem: 'motion',
        hashA: 11,
        hashB: 99,
      }),
    );
    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 4,
        slotA: 1,
        slotB: 2,
        subsystem: 'score',
        hashA: 66,
        hashB: 88,
      }),
    );
    expect(bugBundleFetchCount).toBe(1);

    // Wipe live client session state immediately via disconnect() while the fetch is still in flight
    client.disconnect();
    expect(client.getState().phase).toBe('disconnected');
    expect(client.getState().desyncAlert).toBeNull();

    // exportDesyncBugBundle() after disconnect awaits the still-in-flight auto-freeze capture!
    const exportedWhileInFlight = client.exportDesyncBugBundle();

    // Now resolve the background /bug-bundle response
    const firstResolver = bugBundleResolvers.shift();
    expect(firstResolver).toBeDefined();
    firstResolver?.(Response.json(serverBugBundle));

    const frozen = await client.waitForFrozenDesyncBugBundle();
    expect(frozen).not.toBeNull();
    expect(frozenCallbacks).toHaveLength(1);
    expect(client.getFrozenDesyncBugBundle()).toEqual(frozen);
    expect(await exportedWhileInFlight).toEqual(frozen);
    expect(frozen?.clientSlot).toBe(1);
    expect(frozen?.clientTick).toBe(3);
    expect(frozen?.clientBranchId).toBe(0);
    expect(frozen?.clientHashes).toEqual(tick3Digest);
    expect(frozen?.desyncSubsystem).toBe('motion');
    expect(frozen?.serverBundle.roomId).toBe('arena-desync-freeze');

    // Reconnect and verify stale in-flight capture cleared by clearFrozenDesyncBugBundle() cannot clobber a newer alert
    client.clearFrozenDesyncBugBundle();
    expect(client.getFrozenDesyncBugBundle()).toBeNull();
    await client.connect('arena-desync-freeze');
    const secondHandlers = socketRig.handlers;
    expect(secondHandlers).not.toBeNull();
    if (secondHandlers === null) return;
    secondHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 555,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    secondHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 3,
        slotA: 1,
        slotB: 2,
        subsystem: 'motion',
        hashA: 11,
        hashB: 99,
      }),
    );
    const staleResolver = bugBundleResolvers.shift();
    expect(staleResolver).toBeDefined();
    client.clearFrozenDesyncBugBundle();
    secondHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 4,
        slotA: 1,
        slotB: 2,
        subsystem: 'score',
        hashA: 66,
        hashB: 88,
      }),
    );
    const freshResolver = bugBundleResolvers.shift();
    expect(freshResolver).toBeDefined();
    // Resolve stale capture FIRST -> must be ignored so fresh capture wins!
    staleResolver?.(Response.json(serverBugBundle));
    await Promise.resolve();
    expect(client.getFrozenDesyncBugBundle()).toBeNull();
    freshResolver?.(
      Response.json({
        ...serverBugBundle,
        currentTick: 4,
        desync: { ...serverBugBundle.desync!, tick: 4, subsystem: 'score' },
      }),
    );
    const freshFrozen = await client.waitForFrozenDesyncBugBundle();
    expect(freshFrozen?.desyncSubsystem).toBe('score');
    expect(frozenCallbacks).toHaveLength(2);

    client.dispose();
    disposeHost();
  });

  it('prevents cross-slot rollback 0xd2 spoofing, purges demoted peer hints/overlays, gates onDrainedTickCommands behind WS confirmation, and reports rollback terminal matchStatus', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 500,
      maxPlayers: 3,
      turbo: false,
    };
    const cfgHex = bytesToHex(ARENA_PROTOCOL.encodeConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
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
    let schedNowMs = 1_000;
    let nextTimerId = 1;
    const timers = new Map<number, { due: number; cb: () => void }>();
    const manualSched = {
      now: () => schedNowMs,
      setTimeout: (cb: () => void, delayMs: number) => {
        const id = nextTimerId++;
        timers.set(id, { due: schedNowMs + Math.max(0, delayMs), cb });
        return { id };
      },
      clearTimeout: (h: { readonly id: number }) => {
        timers.delete(h.id);
      },
      advanceBy: (ms: number) => {
        const target = schedNowMs + ms;
        while (true) {
          let earliestId = -1;
          let earliestDue = Number.POSITIVE_INFINITY;
          for (const [id, entry] of timers) {
            if (entry.due <= target && entry.due < earliestDue) {
              earliestDue = entry.due;
              earliestId = id;
            }
          }
          if (earliestId === -1) break;
          const firing = timers.get(earliestId)!;
          timers.delete(earliestId);
          schedNowMs = firing.due;
          firing.cb();
        }
        schedNowMs = target;
      },
    };

    // 1. 3-player rollback P2P: Slot 3 cannot spoof Slot 2 via 0xd2, mismatch demotes ONLY Slot 3 (keeping Slot 2 on P2P),
    //    and demoting an abusive 0xd1 sender purges its speculative hints & invokes onPeerDemoted!
    const dcsByRemoteSlot = new Map<number, RtcDataChannelLike>();
    let nextRemoteSlot = 2;
    const makeMockPc = (
      assignedSlot: number,
      onDc: (dc: RtcDataChannelLike) => void,
    ): RtcPeerConnectionLike => {
      let localDc: RtcDataChannelLike | null = null;
      return {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label: string) {
          let state: 'open' | 'closed' = 'open';
          const dc: RtcDataChannelLike = {
            label,
            binaryType: 'arraybuffer',
            get readyState() {
              return state;
            },
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              state = 'closed';
            },
          };
          localDc = dc;
          onDc(dc);
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: `offer:${assignedSlot}` };
        },
        async createAnswer() {
          return { type: 'answer', sdp: `answer:${assignedSlot}` };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          localDc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {
          localDc?.close();
        },
      };
    };
    const createPc3 = (): RtcPeerConnectionLike => {
      const assignedSlot = nextRemoteSlot++;
      return makeMockPc(assignedSlot, (dc) => {
        dcsByRemoteSlot.set(assignedSlot, dc);
      });
    };

    const simRb = new ArenaSim();
    const bridgeRb = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
      resolveMatchStatus: (hud) => ((hud?.x ?? 0) >= 50 ? 1 : 0),
    });
    const hostRb = new DirectSimHost(simRb, {
      tickHz: 60,
      scheduler: manualSched,
      onFrame: (frame, tel) => bridgeRb.onFrame(frame, tel),
      onConfirmedTick: (ev, tel) => bridgeRb.onConfirmedTick(ev, tel),
    });
    let catchupCalls = 0;
    const demotedSlots: number[] = [];
    const sentHeartbeats: { tick: number; matchStatus: number }[] = [];
    const wsRb: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const clientRb = new LockstepClient(hostRb, adapter, {
      syncMode: 'rollback',
      rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
      p2p: { enabled: true, enableTickGossip: true, createPeerConnection: createPc3 },
      onPeerDemoted: (slot) => demotedSlots.push(slot),
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'rb-3p-hard',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'a'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 101,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        catchupCalls += 1;
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 101,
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
        wsRb.handlers = handlers;
        handlers.onOpen();
        return {
          send(raw) {
            if (raw instanceof Uint8Array) {
              const decoded = ARENA_PROTOCOL.decodeClientWsFrame(raw, arenaCfg);
              if (decoded.type === 'heartbeat') {
                sentHeartbeats.push({
                  tick: decoded.tick,
                  matchStatus: decoded.matchStatus,
                });
              }
            }
          },
          close() {},
        };
      },
    });
    bridgeRb.attach(clientRb);
    await clientRb.connect('rb-3p-hard');
    wsRb.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b111,
        uploaderSlot: 1,
        seed: 101,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    for (const remoteSlot of [2, 3]) {
      wsRb.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: 0,
          fromSlot: remoteSlot,
          signalKind: 'ready',
          payload: new Uint8Array(0),
        }),
      );
    }
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    for (const remoteSlot of [2, 3]) {
      wsRb.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: 0,
          fromSlot: remoteSlot,
          signalKind: 'answer',
          payload: new TextEncoder().encode(`answer:${remoteSlot}`),
        }),
      );
    }
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    expect(dcsByRemoteSlot.size).toBe(2);

    // Advance local speculative prediction to tick 3 (3 x 16.67ms = 51ms at 60 Hz)
    manualSched.advanceBy(51);
    expect(hostRb.getTelemetry()?.rollback?.predictedTick).toBe(3);

    // Honest Slot 2 sends genuine 0xd1 hints at tick 1 (dx = +12, still active < 50) AND tick 3 (dx = +45 -> x = 57 >= 50 speculative terminal!)
    // in one multi-tick resimulation so tick 1 misses speculativeHudRing while simRb sits at predictedTick=3 (x=57)!
    const dc2 = dcsByRemoteSlot.get(2)!;
    const dc3 = dcsByRemoteSlot.get(3)!;
    dc2.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx: 12, dy: 0 }] },
            { tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: 1, dx: 45, dy: 0 }] },
          ],
        },
        arenaCfg,
      ),
    });
    expect(simRb.getPosition().x).toBe(57);

    // Malicious Slot 3 sends 0xd2 tick gossip at tick 1 claiming Slot 2 moved dx = -40!
    // Slot 2's direct 0xd1 hint MUST NOT be overwritten by Slot 3's gossip!
    dc3.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 3,
          entries: [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx: -40, dy: 0 }] }],
        },
        arenaCfg,
      ),
    });
    expect(simRb.getPosition().x).toBe(57);

    // Canonical WS tick 1 arrives confirming Slot 2's dx = +12 -> detects Slot 3's forged 0xd2 mismatch,
    // demotes ONLY Slot 3 to relay, keeps Slot 2 on P2P, performs ZERO extra HTTP catchup fetches,
    // AND MUST NOT leak speculative tick-3 terminal matchStatus=1 onto confirmed tick 1 (where x=12 < 50)!
    const catchupBefore = catchupCalls;
    wsRb.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        0,
        1,
        [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx: 12, dy: 0 }],
        arenaCfg,
      ).frame,
    );
    expect(demotedSlots).toContain(3);
    expect(clientRb.getPeerLinkStates().find((p) => p.slot === 3)?.transport).toBe('relay');
    expect(clientRb.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('p2p');
    expect(catchupCalls).toBe(catchupBefore);
    expect(sentHeartbeats.some((hb) => hb.tick === 1 && hb.matchStatus === 1)).toBe(false);

    // Now Slot 2 injects a speculative 0xd1 hint at tick 2 (dx = +30 -> x = 87), then floods > 64 frames to trigger demotion ->
    // demotion MUST purge ALL of Slot 2's unconfirmed speculative hints at ticks 2 & 3 (rolling simRb back to confirmed x = 12) and fire onPeerDemoted(2)!
    dc2.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [{ tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: 30, dy: 0 }] }],
        },
        arenaCfg,
      ),
    });
    expect(simRb.getPosition().x).toBe(87);
    for (let i = 0; i < 60; i++) {
      dc2.onmessage?.({
        data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
          {
            branchId: 0,
            senderSlot: 2,
            entries: [
              { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: 30, dy: 0 }] },
              { tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: 1, dx: 1, dy: 0 }] },
            ],
          },
          arenaCfg,
        ),
      });
    }
    expect(demotedSlots).toContain(2);
    expect(simRb.getPosition().x).toBe(12);

    // Finding #4: Canonical WS tick 2 delivers dx = +60 (reaching x = 72 >= 50 terminal matchStatus = 1 while predictedTick = 3 > 2!) ->
    // LockstepClient MUST immediately send a terminal heartbeat with matchStatus = 1 at tick 2!
    wsRb.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        0,
        2,
        [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: 60, dy: 0 }],
        arenaCfg,
      ).frame,
    );
    expect(sentHeartbeats.some((hb) => hb.tick === 2 && hb.matchStatus === 1)).toBe(true);

    bridgeRb.detach();
    clientRb.dispose();
    hostRb.dispose();

    // 2. Lockstep 0xd2: onDrainedTickCommands MUST NOT fire on unverified 0xd2 ticks until WS confirms them!
    let lsDc: RtcDataChannelLike | null = null;
    const simLs = new ArenaSim();
    const bridgeLs = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
    });
    const hostLs = new DirectSimHost(simLs, {
      tickHz: 60,
      scheduler: manualSched,
      onFrame: bridgeLs.onFrame,
      onConfirmedTick: bridgeLs.onConfirmedTick,
    });
    const drainedBatches: ArenaCommand[][] = [];
    const wsLs: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const clientLs = new LockstepClient(hostLs, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      p2p: {
        enabled: true,
        enableTickGossip: true,
        createPeerConnection: () =>
          makeMockPc(2, (dc) => {
            lsDc = dc;
          }),
      },
      onDrainedTickCommands: (cmds) => drainedBatches.push([...cmds]),
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'ls-drain-gate',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'b'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 202,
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
              seed: 202,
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
        wsLs.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    bridgeLs.attach(clientLs);
    await clientLs.connect('ls-drain-gate');
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 202,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'answer',
        payload: new TextEncoder().encode('answer:2'),
      }),
    );
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }

    const gossipCmd: ArenaCommand = { tick: 1, seq: 0, playerId: 2, kind: 1, dx: 5, dy: 0 };
    lsDc!.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [{ tick: 1, commands: [gossipCmd] }],
        },
        arenaCfg,
      ),
    });
    // Unverified gossip MUST NOT invoke onDrainedTickCommands!
    expect(drainedBatches).toHaveLength(0);

    // Canonical WS tick 1 arrives -> verifies gossip and NOW invokes onDrainedTickCommands!
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [gossipCmd], arenaCfg).frame,
    );
    expect(drainedBatches).toEqual([[gossipCmd]]);

    clientLs.dispose();
    hostLs.dispose();
  });

  it('forwards Authorization: Bearer sessionToken across connect, snapshot fallback, rewind, replay export, and desync bug bundles, and prevents split-brain on rewind /catchup failures', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 500,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const sessionToken = 'f'.repeat(64);
    const expectedBearer = `Bearer ${sessionToken}`;
    const readAuthLog: string[] = [];

    const sim = new ArenaSim();
    const bridge = createLockstepHostBridge<0 | 1>({ defaultMatchStatus: 0 });
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, unknown>,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(sim, {
      timeline: {
        maxSnapshots: 2,
        snapshotIntervalTicks: 2,
      },
      onFrame: (f, t) => bridge.onFrame(f, t),
      onConfirmedTick: (e, t) => bridge.onConfirmedTick(e, t),
      onError: (msg) => {
        clientRef?.notifySimError(msg);
      },
    });

    const wsBox: { handlers: RoomSocketHandlers | null; closed: boolean } = {
      handlers: null,
      closed: false,
    };
    let catchupMode: 'corrupt_snap' | 'ok' | 'fail_once' | 'fail_always' = 'corrupt_snap';
    let catchupBranchId = 0;
    let catchupCurrentTick = 2;

    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      clientName: 'ArenaClient',
      simVersion: '1.0.0',
      activeMatchStatus: 0,
      protocol: ARENA_PROTOCOL,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    const client = new LockstepClient(host, adapter, {
      baseOrigin: 'https://auth.arena.test',
      jitterBufferTicks: 0,
      fetchFn: async (input, init) => {
        if (input.endsWith('/join')) {
          return Response.json({
            roomId: 'auth-rewind-room',
            slot: 1,
            playerUid: 'uid-auth-1',
            sessionToken,
            role: 'host',
            simVersion: '1.0.0',
            seed: 4242,
            configHex: cfgHex,
            branchId: catchupBranchId,
            currentTick: catchupCurrentTick,
            paused: false,
            matchStatus: 0,
          });
        }

        const authHeader = new Headers(init?.headers).get('Authorization');
        readAuthLog.push(`${new URL(input).pathname}:${authHeader ?? 'none'}`);
        if (authHeader !== expectedBearer) {
          return Response.json({ error: 'Missing or invalid Bearer token' }, { status: 401 });
        }

        if (input.includes('/bug-bundle')) {
          const bugBundle: RoomBugBundle<ArenaSlotLabel> = {
            roomId: 'auth-rewind-room',
            simVersion: '1.0.0',
            seed: 4242,
            configHex: cfgHex,
            branchId: catchupBranchId,
            currentTick: catchupCurrentTick,
            replayStreamHex: '',
            desync: {
              branchId: catchupBranchId,
              tick: catchupCurrentTick,
              slotA: 1,
              slotB: 2,
              subsystem: 'motion',
              hashesA: createStateDigest(1, 2, 3, 4, 5),
              hashesB: createStateDigest(9, 2, 3, 4, 5),
            },
            safeSpots: [],
          };
          return Response.json(bugBundle);
        }

        if (catchupMode === 'fail_once') {
          catchupMode = 'ok';
          return new Response('transient wake 503', { status: 503 });
        }
        if (catchupMode === 'fail_always') {
          return new Response('persistent 503', { status: 503 });
        }

        const ignoreSnapshots = new URL(input).searchParams.get('ignoreSnapshots') === '1';
        const useCorruptSnap = catchupMode === 'corrupt_snap' && !ignoreSnapshots;
        if (catchupMode === 'corrupt_snap' && ignoreSnapshots) {
          catchupMode = 'ok';
        }
        const snapSim = new ArenaSim();
        snapSim.init(4242, arenaCfg);
        snapSim.setBranchId(catchupBranchId);
        for (let t = 1; t <= catchupCurrentTick; t += 1) {
          snapSim.step(t, []);
        }
        const validSnap = snapSim.serialize();

        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: catchupBranchId,
              currentTick: catchupCurrentTick,
              paused: false,
              matchStatus: 0,
              snapshot: ignoreSnapshots
                ? null
                : {
                    branchId: catchupBranchId,
                    tick: catchupCurrentTick,
                    rootHash: useCorruptSnap ? 0xdeadbeef : snapSim.hash().root,
                    stateBlob: validSnap,
                  },
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        wsBox.closed = false;
        handlers.onOpen();
        return {
          send() {},
          close() {
            wsBox.closed = true;
          },
        };
      },
    });
    clientRef = client;
    bridge.attach(client);

    try {
      // 1. connect() + snapshot-fallback /catchup both carry Authorization: Bearer <sessionToken>
      await client.connect('auth-rewind-room');
      expect(client.getState().usedSnapshotFallback).toBe(true);
      expect(readAuthLog).toEqual([
        `/api/rooms/auth-rewind-room/catchup:${expectedBearer}`,
        `/api/rooms/auth-rewind-room/catchup:${expectedBearer}`,
      ]);

      // Re-connect at tick 10 with a valid snapshot so initFromSnapshot sets minReplayableTick === 10 (> 2)
      client.disconnect();
      catchupMode = 'ok';
      catchupBranchId = 0;
      catchupCurrentTick = 10;
      await client.connect('auth-rewind-room');
      expect(client.getState().usedSnapshotFallback).toBe(false);
      expect(host.getTelemetry()?.minReplayableTick).toBe(10);

      for (let t = 11; t <= 12; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }

      // 2. exportFullReplay() when minReplayableTick > 0 fetches /catchup?ignoreSnapshots=1 WITH Bearer token
      catchupBranchId = 0;
      catchupCurrentTick = 12;
      const replay = await client.exportFullReplay();
      expect(replay.usedCatchupHistory).toBe(true);
      expect(replay.tick).toBe(12);

      // 3. Rewind below minReplayableTick with transient single /catchup 503:
      //    - blocks sendCommands() while hydrating
      //    - retries /catchup WITH Bearer token and recovers cleanly onto branch 1!
      catchupMode = 'fail_once';
      catchupBranchId = 1;
      catchupCurrentTick = 2;
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
          paused: false,
          actorSlot: 1,
          branchId: 1,
          targetTick: 2,
        }),
      );
      // While rewind rehydration is in flight, both player and host frame sends MUST be blocked
      expect(
        client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: 1, dx: 1, dy: 0 }]),
      ).toBe(false);
      expect(client.sendCustomHostFrame(new Uint8Array([CUSTOM_C2S_PING, 9]))).toBe(
        false,
      );

      // Buffer tick 3 on branch 1 while rewind catchup retry is in flight
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerTickFrame(
          1,
          3,
          [{ tick: 3, seq: 0, playerId: 1, kind: 1, dx: 5, dy: 0 }],
          arenaCfg,
        ).frame,
      );

      await new Promise((r) => setTimeout(r, 30));
      expect(client.getState().phase).toBe('connected');
      expect(client.sendCustomHostFrame(new Uint8Array([CUSTOM_C2S_PING, 9]))).toBe(
        true,
      );
      expect(client.getBranchId()).toBe(1);
      expect(client.getAppliedTick()).toBe(3);
      expect(sim.getPosition().x).toBe(5);

      // 4. Desync auto-freeze AND manual exportDesyncBugBundle() both carry Authorization: Bearer <sessionToken>
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
          slotA: 1,
          slotB: 2,
          subsystem: 'motion',
          branchId: 1,
          tick: 3,
          hashA: 1,
          hashB: 9,
        }),
      );
      const frozen = await client.waitForFrozenDesyncBugBundle();
      expect(frozen?.serverBundle.roomId).toBe('auth-rewind-room');
      const manualDiag = await client.exportDesyncBugBundle();
      expect(manualDiag.serverBundle.roomId).toBe('auth-rewind-room');

      // Advance again so minReplayableTick > 1, then trigger persistent /catchup failure on branch 2 ->
      // MUST close socket and transition phase -> 'error' (never left in split-brain 'connected' on branch 2!)
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerPauseStateFrame({
          paused: false,
          matchStatus: 0,
          actorSlot: 1,
          branchId: 1,
          currentTick: 3,
        }),
      );
      for (let t = 4; t <= 12; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(1, t, [], arenaCfg).frame,
        );
      }
      catchupMode = 'fail_always';
      catchupBranchId = 2;
      catchupCurrentTick = 1;
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
          paused: false,
          actorSlot: 1,
          branchId: 2,
          targetTick: 1,
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(wsBox.closed).toBe(true);
      expect(client.getState().phase).toBe('error');
      expect(client.getState().lastError).toContain('Rewind re-hydration failed');
      expect(readAuthLog.every((entry) => entry.endsWith(`:${expectedBearer}`))).toBe(true);
    } finally {
      bridge.detach();
      client.dispose();
      host.dispose();
    }
  });
});
