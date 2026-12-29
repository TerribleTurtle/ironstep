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
import type {
  RuntimeScheduler,
  RuntimeTimerHandle,
} from '../runtime/workerRuntime.ts';
import { createStateDigest, fnv1aBytes } from '../sim/hash.ts';
import type { PeerLinkState } from '../sim/types.ts';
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
  ArenaSlotLabel,
} from '../../test/helpers/lockstepClientHarness.ts';
import { LockstepClient } from './index.ts';
import type {
  CreateRtcPeerConnectionFn,
  LockstepClientAdapter,
  RollbackSimHost,
  RoomSocketConnection,
  RoomSocketHandlers,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from './index.ts';

describe('LockstepClient opt-in WebRTC P2P mesh, hints, gossip verification & relay fallback', () => {
  it('integrates opt-in P2P mesh, early peer hints, verified tick gossip dedup/tamper recovery, custom frames, coverage gating, and branch/reset window flush', async () => {
    // Minimal deterministic mock WebRTC fabric bridging two LockstepClient instances in memory
    class PairDataChannel implements RtcDataChannelLike {
      public readonly label: string;
      public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
      public binaryType = 'arraybuffer';
      public onopen: (() => void) | null = null;
      public onclose: (() => void) | null = null;
      public onerror: ((event: unknown) => void) | null = null;
      public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
      public peer: PairDataChannel | null = null;

      public constructor(label: string) {
        this.label = label;
      }

      public open(): void {
        if (this.readyState === 'open' || this.readyState === 'closed') return;
        this.readyState = 'open';
        this.onopen?.();
      }

      public send(data: Uint8Array): void {
        if (this.readyState !== 'open') throw new Error('closed');
        if (this.peer !== null && this.peer.readyState === 'open') {
          this.peer.onmessage?.({ data: data.slice() });
        }
      }

      public close(): void {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        this.onclose?.();
      }
    }

    const allPcs: PairPeerConnection[] = [];
    class PairPeerConnection implements RtcPeerConnectionLike {
      public readonly id: number;
      public connectionState = 'new';
      public iceConnectionState = 'new';
      public onicecandidate:
        | ((event: { readonly candidate: RtcIceCandidateLike | null }) => void)
        | null = null;
      public ondatachannel:
        | ((event: { readonly channel: RtcDataChannelLike }) => void)
        | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public dc: PairDataChannel | null = null;
      public closed = false;

      public constructor(id: number) {
        this.id = id;
        allPcs.push(this);
      }

      public createDataChannel(
        label: string,
        _init?: RtcDataChannelInitLike,
      ): RtcDataChannelLike {
        const ch = new PairDataChannel(label);
        this.dc = ch;
        return ch;
      }

      public async createOffer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'offer', sdp: `o:${this.id}` };
      }

      public async createAnswer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'answer', sdp: `a:${this.id}` };
      }

      public async setLocalDescription(): Promise<void> {
        this.onicecandidate?.({
          candidate: { candidate: `candidate:${this.id} 1 udp 1 127.0.0.1 900${this.id} typ host` },
        });
      }

      public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
        if (desc.type === 'answer') {
          const remoteId = Number.parseInt(desc.sdp.split(':')[1] ?? '0', 10);
          const remote = allPcs.find((p) => p.id === remoteId);
          if (remote !== undefined && this.dc !== null && !this.closed && !remote.closed) {
            const rdc = new PairDataChannel(this.dc.label);
            remote.dc = rdc;
            this.dc.peer = rdc;
            rdc.peer = this.dc;
            remote.ondatachannel?.({ channel: rdc });
            this.dc.open();
            rdc.open();
          }
        }
      }

      public async addIceCandidate(): Promise<void> {
        // Accept Trickle ICE candidate
      }

      public close(): void {
        this.closed = true;
        this.dc?.close();
      }
    }

    let nextPcId = 1;
    const createPc: CreateRtcPeerConnectionFn = () => new PairPeerConnection(nextPcId++);

    class SyncFakeScheduler implements RuntimeScheduler {
      public currentMs = 0;
      private nextId = 1;
      private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

      public now(): number {
        return this.currentMs;
      }

      public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
        const id = this.nextId++;
        this.timers.set(id, { dueMs: this.currentMs + Math.max(0, delayMs), cb: callback });
        return { id };
      }

      public clearTimeout(handle: RuntimeTimerHandle): void {
        this.timers.delete(handle.id);
      }

      public advanceBy(ms: number): void {
        const target = this.currentMs + ms;
        while (true) {
          let nextDue = Infinity;
          let nextId: number | null = null;
          for (const [id, entry] of this.timers) {
            if (entry.dueMs <= target && entry.dueMs < nextDue) {
              nextDue = entry.dueMs;
              nextId = id;
            }
          }
          if (nextId === null) break;
          const entry = this.timers.get(nextId);
          this.timers.delete(nextId);
          if (entry !== undefined) {
            this.currentMs = entry.dueMs;
            entry.cb();
          }
        }
        this.currentMs = target;
      }
    }

    const arenaCfg: ArenaConfig = { tickHz: 60, arenaRadius: 200, maxPlayers: 4, turbo: false };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const sched1 = new SyncFakeScheduler();
    const sched2 = new SyncFakeScheduler();

    const sim1 = new ArenaSim();
    const sim2 = new ArenaSim();
    const clientRefs: {
      1: LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C> | null;
      2: LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C> | null;
    } = { 1: null, 2: null };

    const host1 = new DirectSimHost(sim1, {
      scheduler: sched1,
      tickHz: 60,
      onConfirmedTick: (ev) => {
        clientRefs[1]?.notifyConfirmedTick(ev.sessionId, ev.tick, ev.branchId, ev.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
      onFrame: (f, tel) => {
        clientRefs[1]?.notifySimFrame(tel.sessionId, f.meta.tick, f.meta.branchId, f.meta.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
    });
    const host2 = new DirectSimHost(sim2, {
      scheduler: sched2,
      tickHz: 60,
      onConfirmedTick: (ev) => {
        clientRefs[2]?.notifyConfirmedTick(ev.sessionId, ev.tick, ev.branchId, ev.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
      onFrame: (f, tel) => {
        clientRefs[2]?.notifySimFrame(tel.sessionId, f.meta.tick, f.meta.branchId, f.meta.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
    });

    const sockets = new Map<number, RoomSocketHandlers>();
    const peerChanges1: PeerLinkState[] = [];
    const peerHints1: { senderSlot: number; tick: number; commands: readonly ArenaCommand[] }[] = [];
    const customPeerFrames2: { senderSlot: number; opcode: number; payload: Uint8Array }[] = [];
    const errors2: string[] = [];
    let rehydrateFetches2 = 0;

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

    const makeFetch = (slot: 1 | 2) => async (input: string) => {
      if (input.includes('/join')) {
        return new Response(
          JSON.stringify({
            roomId: 'p2p-arena',
            slot,
            playerUid: `uid-${slot}`,
            sessionToken: `${slot}`.repeat(64),
            role: slot === 1 ? 'host' : 'guest',
            simVersion: '1.0.0',
            seed: 4242,
            configHex: cfgHex,
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            inLobby: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (slot === 2) {
        rehydrateFetches2 += 1;
      }
      const bundle = ARENA_PROTOCOL.encodeCatchupBundle({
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
      });
      return new Response(new Uint8Array(bundle), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    };

    const makeOpenSocket = (slot: 1 | 2) => async (
      _url: string,
      _protocols: readonly string[],
      handlers: RoomSocketHandlers,
    ): Promise<RoomSocketConnection> => {
      sockets.set(slot, handlers);
      handlers.onOpen();
      return {
        send(data) {
          if (typeof data === 'string') return;
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          const decoded = ARENA_PROTOCOL.decodeClientWsFrameTagged(bytes, arenaCfg);
          if (decoded.kind === 'core' && decoded.frame.type === 'rtcSignal') {
            const target = sockets.get(decoded.frame.toSlot);
            target?.onMessage(
              ARENA_PROTOCOL.encodeServerRtcSignalFrame({
                branchId: decoded.frame.branchId,
                fromSlot: slot,
                signalKind: decoded.frame.signalKind,
                payload: decoded.frame.payload,
              }),
            );
          }
        },
        close() {
          sockets.delete(slot);
        },
      };
    };

    const c1 = new LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C>(
      host1,
      adapter,
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
        p2p: { enabled: true, createPeerConnection: createPc, pingIntervalMs: 500 },
        now: () => sched1.now(),
        scheduleInterval: () => () => {},
        fetchFn: makeFetch(1),
        openSocketFn: makeOpenSocket(1),
        onPeerLinkStateChange: (peer) => peerChanges1.push(peer),
        onPeerInputHint: (senderSlot, tick, commands) => {
          peerHints1.push({ senderSlot, tick, commands });
        },
      },
    );
    const c2 = new LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C>(
      host2,
      adapter,
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
        p2p: { enabled: true, createPeerConnection: createPc, pingIntervalMs: 500 },
        now: () => sched2.now(),
        scheduleInterval: () => () => {},
        fetchFn: makeFetch(2),
        openSocketFn: makeOpenSocket(2),
        onCustomPeerFrame: (senderSlot, opcode, payload) => {
          customPeerFrames2.push({ senderSlot, opcode, payload });
        },
        onError: (msg) => errors2.push(msg),
      },
    );
    clientRefs[1] = c1;
    clientRefs[2] = c2;

    await c1.connect('p2p-arena');
    await c2.connect('p2p-arena');

    // Deliver Welcome frames in Waiting Room (inLobby=true): P2P pre-warms before tick 0!
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: true,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    sockets.get(2)?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: true,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }

    // Both clients transitioned to transport: 'p2p', fired onPeerLinkStateChange, and report full P2P coverage
    expect(c1.hasFullP2pCoverage()).toBe(true);
    expect(c2.hasFullP2pCoverage()).toBe(true);
    expect(c1.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('p2p');
    expect(peerChanges1.some((p) => p.slot === 2 && p.transport === 'p2p')).toBe(true);

    // Custom P2P frame (0xd5) reaches slot 2 directly over DataChannel
    expect(c1.sendCustomPeerFrame(0x33, new Uint8Array([1, 2, 3]))).toBe(true);
    expect(customPeerFrames2).toHaveLength(1);
    expect(customPeerFrames2[0]?.senderSlot).toBe(1);
    expect(customPeerFrames2[0]?.opcode).toBe(0x33);

    // Spectators present -> hasFullP2pCoverage() MUST return false
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 2,
        spectatorCount: 1,
        players: [
          { slot: 1, role: 'host', displayName: 'Host', connected: true },
          { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
        ],
      }),
    );
    expect(c1.hasFullP2pCoverage()).toBe(false);
    // Spectator leaves -> coverage restored
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 2,
        spectatorCount: 0,
        players: [
          { slot: 1, role: 'host', displayName: 'Host', connected: true },
          { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
        ],
      }),
    );
    expect(c1.hasFullP2pCoverage()).toBe(true);

    // Leave lobby / unpause match
    for (const s of [1, 2]) {
      sockets.get(s)?.onMessage(
        ARENA_PROTOCOL.encodeServerPauseStateFrame({
          branchId: 0,
          paused: false,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          actorSlot: 1,
          currentTick: 0,
        }),
      );
    }

    // Slot 2 sends command -> P2P early hint (0xd1) reaches Slot 1 before WS tick 1!
    const p2Move: ArenaCommand = { tick: 0, seq: 0, playerId: 2, kind: 1, dx: 4, dy: -2 };
    expect(c2.sendCommands([p2Move])).toBe(true);
    expect(peerHints1).toHaveLength(1);
    expect(peerHints1[0]?.senderSlot).toBe(2);
    expect(peerHints1[0]?.tick).toBe(1);

    // Advance Slot 1 by 1 speculative tick (17 ms at 60 Hz): executes P2's early hint!
    sched1.advanceBy(18);
    expect(host1.getTelemetry()?.rollback?.predictedTick).toBe(1);

    // Canonical WS tick 1 arrives on Slot 1 FIRST -> exact hit (0 rollbacks!), AND Slot 1 gossips tick 1 via 0xd2 to Slot 2!
    const tick1Cmd: ArenaCommand = { tick: 1, seq: 0, playerId: 2, kind: 1, dx: 4, dy: -2 };
    const tick1Frame = ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [tick1Cmd], arenaCfg).frame;
    sockets.get(1)?.onMessage(tick1Frame);
    expect(host1.getTelemetry()?.rollback?.rollbackCount).toBe(0);
    expect(host1.getConfirmedTick()).toBe(1);

    // Slot 2 received Slot 1's 0xd2 gossip before WS tick 1 arrived: in rollback mode 0xd2 is strictly speculative!
    expect(host2.getConfirmedTick()).toBe(0);
    // Now canonical WS tick 1 arrives at Slot 2 -> verified byte match, commits tick 1 cleanly!
    sockets.get(2)?.onMessage(tick1Frame);
    expect(host2.getConfirmedTick()).toBe(1);
    expect(errors2).toEqual([]);

    // remoteBranch flushes sliding windows WITHOUT tearing down healthy open RTCPeerConnections
    const pcsBeforeBranch = allPcs.length;
    for (const s of [1, 2]) {
      sockets.get(s)?.onMessage(
        ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
          branchId: 1,
          targetTick: 0,
          paused: false,
          actorSlot: 1,
        }),
      );
    }
    expect(allPcs.length).toBe(pcsBeforeBranch);
    expect(allPcs.every((pc) => !pc.closed)).toBe(true);
    expect(c1.hasFullP2pCoverage()).toBe(true);

    // Tampered P2P tick gossip on Slot 2 -> canonical WS tick 1 mismatch triggers fallback + rehydration!
    const forgedTick1 = ARENA_PROTOCOL.encodeRtcTickBundleFrame(
      {
        branchId: 1,
        senderSlot: 1,
        entries: [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 99, dy: 0 }] }],
      },
      arenaCfg,
    );
    const pc2 = allPcs.find((p) => p.dc !== null && !p.closed && p.id === 2);
    pc2?.dc?.onmessage?.({ data: forgedTick1 });
    expect(host2.getConfirmedTick()).toBe(0);

    // Canonical WS tick 1 (empty commands) arrives -> detects mismatch vs forged gossip in rollback mode ->
    // demotes ONLY offending senderSlot 1 to relay WITHOUT disabling P2P globally or triggering HTTP rehydration!
    const canonicalEmptyTick1 = ARENA_PROTOCOL.encodeServerTickFrame(1, 1, [], arenaCfg).frame;
    const fetchesBeforeMismatch = rehydrateFetches2;
    sockets.get(2)?.onMessage(canonicalEmptyTick1);
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }
    expect(errors2.some((e) => e.includes('P2P tick gossip mismatch'))).toBe(true);
    expect(c2.isP2pEnabled()).toBe(true);
    expect(c2.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('relay');
    expect(rehydrateFetches2).toBe(fetchesBeforeMismatch);
    expect(host2.getConfirmedTick()).toBe(1);

    // 5-player room clamps P2P cleanly back to relay
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerPeerRosterFrame({
        branchId: 1,
        connectedMask: 0b11111,
        uploaderSlot: 1,
        playerCount: 5,
        currentTick: 1,
      }),
    );
    expect(c1.hasFullP2pCoverage()).toBe(false);
    expect(c1.getPeerLinkStates().every((p) => p.transport === 'relay')).toBe(true);

    // Backwards compatibility: RollbackSimHost omitting optional pushPeerInputHints? works cleanly
    const minimalRollbackHost: RollbackSimHost<ArenaConfig, ArenaCommand> = {
      init: () => 1,
      initFromSnapshot: () => 1,
      setPaused: () => {},
      pushRemoteTick: () => {},
      pushRemoteCatchup: () => {},
      pushRemoteBranch: () => {},
      exportState: async () => ({
        sessionId: 1,
        requestId: 1,
        tick: 0,
        branchId: 0,
        minReplayableTick: 0,
        maxRecordedTick: 0,
        hashes: createStateDigest(0, 0, 0, 0, 0),
        snapshot: new Uint8Array(0),
      }),
      getTelemetry: () => null,
      enqueue: () => {},
      enqueueBatch: () => {},
      setClockDilation: () => {},
      setInputDelay: () => {},
    };
    const compatClient = new LockstepClient(minimalRollbackHost, adapter, {
      syncMode: 'rollback',
      p2p: false,
    });
    expect(compatClient.isP2pEnabled()).toBe(false);
    compatClient.dispose();

    c1.dispose();
    c2.dispose();
    host1.dispose();
    host2.dispose();
  });

  it('caps unverified P2P tick-tail gossip so a forged flood can never evict hashes or silently drop canonical WS ticks', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 64,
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
      now: () => sched.now(),
      onConfirmedTick: (ev) => {
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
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

    interface FloodDc {
      label: string;
      binaryType: string;
      readyState: 'connecting' | 'open' | 'closing' | 'closed';
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onerror: ((event: unknown) => void) | null;
      onmessage: ((event: { readonly data: unknown }) => void) | null;
      send: (data: Uint8Array) => void;
      close: () => void;
    }

    const dcBox: { dc: FloodDc | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          const dc: FloodDc = {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              dc.readyState = 'closed';
            },
          };
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          const dc: FloodDc = {
            label: 'ironstep.p2p',
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              dc.readyState = 'closed';
            },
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

    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let catchupFetches = 0;
    const errors: string[] = [];

    const client = new LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C>(
      host,
      adapter,
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
        p2p: { enabled: true, createPeerConnection: createPc, pingIntervalMs: 500 },
        now: () => sched.now(),
        scheduleInterval: () => () => {},
        onError: (msg) => errors.push(msg),
        fetchFn: async (input) => {
          if (input.endsWith('/join')) {
            return new Response(
              JSON.stringify({
                roomId: 'flood-arena',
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
          catchupFetches += 1;
          const bundle = ARENA_PROTOCOL.encodeCatchupBundle({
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
          });
          return new Response(new Uint8Array(bundle), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        },
        openSocketFn: async (_url, _protocols, handlers) => {
          wsBox.handlers = handlers;
          handlers.onOpen();
          return {
            send() {},
            close() {},
          };
        },
      },
    );

    clientRef = client;
    await client.connect('flood-arena');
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
    // Open P2P link from slot 1 -> slot 2 via offer signal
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
    expect(dcBox.dc).not.toBeNull();
    expect(client.hasFullP2pCoverage()).toBe(true);

    // Untrusted peer floods 280 forged sequential ticks (18 batches of 16 ticks) ahead of WS!
    for (let start = 1; start <= 280; start += 16) {
      const entries = [];
      for (let t = start; t < start + 16 && t <= 280; t += 1) {
        entries.push({
          tick: t,
          commands: [{ tick: t, seq: 0, playerId: 1, kind: 1, dx: 9, dy: 0 }],
        });
      }
      const forgedBundle = ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        { branchId: 0, senderSlot: 1, entries },
        arenaCfg,
      );
      dcBox.dc?.onmessage?.({ data: forgedBundle });
    }

    // Victim must NEVER advance unboundedly ahead of canonical WS (capped at <= 16 unverified ticks)
    expect(host.getConfirmedTick()).toBeLessThanOrEqual(16);

    // Canonical WS tick 1 (empty commands) arrives -> MUST still detect mismatch against tick 1 and demote senderSlot 1 to relay!
    const fetchesBeforeWs = catchupFetches;
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [], arenaCfg).frame);
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }
    expect(errors.some((e) => e.includes('P2P tick gossip mismatch at tick 1'))).toBe(true);
    expect(client.isP2pEnabled()).toBe(true);
    expect(client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('relay');
    expect(catchupFetches).toBe(fetchesBeforeWs);
    expect(host.getConfirmedTick()).toBe(1);

    client.dispose();
    host.dispose();
  });

  it('catches 32-bit FNV-1a colliding 0xd2 tick gossip via exact canonical commandsBlob byte comparison', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 2,
      turbo: false,
    };
    // Deterministic birthday search for two distinct ArenaCommand lists with the EXACT same 32-bit fnv1aBytes
    const seen = new Map<number, ArenaCommand>();
    let collidingPair: readonly [ArenaCommand, ArenaCommand] | null = null;
    for (let i = 1; i <= 150000; i += 1) {
      const candidate: ArenaCommand = {
        tick: 1,
        seq: 0,
        playerId: 1,
        kind: 1,
        dx: i,
        dy: (i * 2654435761) | 0,
      };
      const blob = ARENA_PROTOCOL.encodeTickCommands([candidate], arenaCfg);
      const h = fnv1aBytes(blob);
      const prev = seen.get(h);
      if (prev !== undefined && prev.dx !== candidate.dx) {
        collidingPair = [prev, candidate];
        break;
      }
      seen.set(h, candidate);
    }
    expect(collidingPair).not.toBeNull();
    const [forgedCmd, canonicalCmd] = collidingPair!;
    const forgedBlob = ARENA_PROTOCOL.encodeTickCommands([forgedCmd], arenaCfg);
    const canonicalBlob = ARENA_PROTOCOL.encodeTickCommands([canonicalCmd], arenaCfg);
    expect(fnv1aBytes(forgedBlob)).toBe(fnv1aBytes(canonicalBlob));
    expect(forgedBlob).not.toEqual(canonicalBlob);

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
    const sim = new ArenaSim();
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(sim, {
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

    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let catchupFetches = 0;
    const errors: string[] = [];
    const client = new LockstepClient(host, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      onError: (msg) => errors.push(msg),
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'collision-arena',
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
        catchupFetches += 1;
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
        return { send() {}, close() {} };
      },
    });
    clientRef = client;
    await client.connect('collision-arena');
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

    // Peer 1 injects forgedCmd over 0xd2; server delivers FNV-1a-colliding canonicalCmd over WS!
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        { branchId: 0, senderSlot: 1, entries: [{ tick: 1, commands: [forgedCmd] }] },
        arenaCfg,
      ),
    });
    const fetchesBefore = catchupFetches;
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [canonicalCmd], arenaCfg).frame,
    );
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }

    expect(errors.some((e) => e.includes('P2P tick gossip mismatch at tick 1'))).toBe(true);
    expect(client.isP2pEnabled()).toBe(false);
    expect(catchupFetches).toBe(fetchesBefore + 1);

    client.dispose();
    host.dispose();
  });

  it('gates heartbeats, snapshot uploads, hashCheck replies, matchStatus, and onConfirmedTick behind highestWsVerifiedTick and flushes on WS confirmation', async () => {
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
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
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

    const confirmedEvents: number[] = [];
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      scheduler: sched,
      onConfirmedTick: (ev) => {
        confirmedEvents.push(ev.tick);
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          ev.tick >= 2 ? 1 : 0,
        );
      },
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          f.meta.tick >= 2 ? 1 : 0,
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
          const dc: RtcDataChannelLike = {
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
          dcBox.dc = dc;
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          dcBox.dc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    const sentWsFrames: ReturnType<typeof ARENA_PROTOCOL.decodeClientWsFrameTagged>[] = [];
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      heartbeatIntervalTicks: 2,
      snapshotUploadIntervalTicks: 2,
      autoUploadSnapshots: true,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'gated-arena',
              slot: 1,
              playerUid: 'uid-1',
              sessionToken: '1'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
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
              matchStatus: 0,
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
          send(data) {
            if (typeof data !== 'string') {
              sentWsFrames.push(
                ARENA_PROTOCOL.decodeClientWsFrameTagged(
                  data instanceof Uint8Array ? data : new Uint8Array(data),
                  arenaCfg,
                ),
              );
            }
          },
          close() {},
        };
      },
    });
    clientRef = client;
    await client.connect('gated-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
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
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'answer',
        payload: new TextEncoder().encode('answer:2'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    expect(dcBox.dc).not.toBeNull();
    sentWsFrames.length = 0;

    // Peer 2 sends unverified 0xd2 gossip for ticks 1, 2, AND 3 (continuous gossip lead: tick 3 stays unverified!)
    const cmd1: ArenaCommand = { tick: 1, seq: 0, playerId: 2, kind: 1, dx: 5, dy: 0 };
    const cmd3: ArenaCommand = { tick: 3, seq: 0, playerId: 2, kind: 1, dx: 7, dy: 0 };
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            { tick: 1, commands: [cmd1] },
            { tick: 2, commands: [] },
            { tick: 3, commands: [cmd3] },
          ],
        },
        arenaCfg,
      ),
    });
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    // Server sends hashCheck for unverified tick 2 AND caller explicitly invokes uploadSnapshotNow() while highestWsVerifiedTick === 0
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerHashCheckFrame(0, 2));
    const manualUploadWhileUnverified = await client.uploadSnapshotNow();
    expect(manualUploadWhileUnverified).toBe(false);

    // ZERO heartbeats, snapshot uploads, hashCheck replies, matchStatus transitions, or onConfirmedTick before WS!
    expect(confirmedEvents).toEqual([]);
    expect(host.getConfirmedTick()).toBe(0);
    expect(client.getState().matchStatus).toBe(0);
    expect(
      sentWsFrames.filter(
        (f) =>
          f.kind === 'core' &&
          (f.frame.type === 'heartbeat' || f.frame.type === 'snapshotUpload'),
      ),
    ).toEqual([]);

    // Now canonical WS ticks 1 & 2 arrive WHILE tick 3 is STILL unverified in flight (continuous 0xd2 lead: p2pGossipPendingBlobs.size === 1)!
    // Deferred confirmed events, matchStatus, heartbeat & snapshot upload for verified tick 2 MUST still flush without starvation!
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [cmd1], arenaCfg).frame,
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 2, [], arenaCfg).frame,
    );
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }

    expect(confirmedEvents).toEqual([1, 2]);
    expect(host.getConfirmedTick()).toBe(2);
    expect(client.getState().matchStatus).toBe(1);
    const heartbeats = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'heartbeat',
    );
    const uploads = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'snapshotUpload',
    );
    expect(heartbeats).toHaveLength(2);
    for (const hb of heartbeats) {
      if (hb.kind === 'core' && hb.frame.type === 'heartbeat') {
        expect(hb.frame.tick).toBe(2);
      }
    }
    expect(uploads).toHaveLength(1);
    if (uploads[0]?.kind === 'core' && uploads[0].frame.type === 'snapshotUpload') {
      expect(uploads[0].frame.tick).toBe(2);
    }

    // Subsequent hashCheck for verified tick 2 now succeeds immediately
    const hbBeforeCheck = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'heartbeat',
    ).length;
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerHashCheckFrame(0, 2));
    const hbAfterCheck = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'heartbeat',
    ).length;
    expect(hbAfterCheck).toBe(hbBeforeCheck + 1);

    client.dispose();
    host.dispose();
  });

  it('enforces P2P 0xd1 hint tick window bounds, <= 2 revisions per tick, and per-peer token-bucket relay fallback', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 3,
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
    const nowMs = 5000;
    const sched: RuntimeScheduler = {
      now: () => nowMs,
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
    interface MockHintDc {
      label: string;
      binaryType: string;
      readyState: 'connecting' | 'open' | 'closing' | 'closed';
      closed: boolean;
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onerror: ((event: unknown) => void) | null;
      onmessage: ((event: { readonly data: unknown }) => void) | null;
      send: (data: Uint8Array) => void;
      close: () => void;
    }

    const dcsByRemoteSlot = new Map<number, MockHintDc>();
    let nextCreatedSlot = 2;

    const createPc: CreateRtcPeerConnectionFn = () => {
      const assignedRemoteSlot = nextCreatedSlot++;
      let localDc: MockHintDc | null = null;
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          const dc: MockHintDc = {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            closed: false,
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              dc.closed = true;
              dc.readyState = 'closed';
            },
          };
          localDc = dc;
          dcsByRemoteSlot.set(assignedRemoteSlot, dc);
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: `offer:${assignedRemoteSlot}` };
        },
        async createAnswer() {
          return { type: 'answer', sdp: `answer:${assignedRemoteSlot}` };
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
      return pc;
    };

    const observedHints: { senderSlot: number; tick: number; dx: number }[] = [];
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      syncMode: 'rollback',
      rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => nowMs,
      scheduleInterval: () => () => {},
      onPeerInputHint: (senderSlot, tick, cmds) => {
        observedHints.push({ senderSlot, tick, dx: cmds[0]?.dx ?? 0 });
      },
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'hint-bounds-arena',
              slot: 1,
              playerUid: 'uid-1',
              sessionToken: '1'.repeat(64),
              role: 'host',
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
                { slot: 1, role: 'host', displayName: 'P1', connected: true },
                { slot: 2, role: 'guest', displayName: 'P2', connected: true },
                { slot: 3, role: 'guest', displayName: 'P3', connected: true },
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
        return { send() {}, close() {} };
      },
    });
    clientRef = client;
    await client.connect('hint-bounds-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b111,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    for (const remoteSlot of [2, 3]) {
      wsBox.handlers?.onMessage(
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
      wsBox.handlers?.onMessage(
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
    expect(client.hasFullP2pCoverage()).toBe(true);
    const dc2 = dcsByRemoteSlot.get(2)!;
    const dc3 = dcsByRemoteSlot.get(3)!;
    expect(dc2).toBeDefined();
    expect(dc3).toBeDefined();

    // 1. Out-of-window far-future 0xd1 entries (tick 50,000) MUST be rejected
    dc2.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            {
              tick: 50000,
              commands: [{ tick: 50000, seq: 0, playerId: 2, kind: 1, dx: 9, dy: 0 }],
            },
          ],
        },
        arenaCfg,
      ),
    });
    expect(observedHints).toEqual([]);

    // 2. Oscillating A -> B -> A -> B on (slot 2, tick 1) MUST be capped at <= 2 revisions
    for (const dx of [10, 20, 10, 20]) {
      dc2.onmessage?.({
        data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
          {
            branchId: 0,
            senderSlot: 2,
            entries: [
              { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx, dy: 0 }] },
            ],
          },
          arenaCfg,
        ),
      });
    }
    expect(observedHints).toEqual([
      { senderSlot: 2, tick: 1, dx: 10 },
      { senderSlot: 2, tick: 1, dx: 20 },
    ]);

    // 3. Flooding 0xd1 bundles from Slot 2 exhausts Slot 2's token bucket and falls ONLY Slot 2 back to WS relay!
    for (let burst = 0; burst < 80; burst += 1) {
      dc2.onmessage?.({
        data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
          {
            branchId: 0,
            senderSlot: 2,
            entries: [
              {
                tick: 2,
                commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: burst + 1, dy: 0 }],
              },
            ],
          },
          arenaCfg,
        ),
      });
    }
    expect(dc2.closed).toBe(true);
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('relay');
    // Honest Slot 3 stays on P2P undisturbed!
    expect(dc3.closed).toBe(false);
    expect(client.getPeerLinkStates().find((p) => p.slot === 3)?.transport).toBe('p2p');

    // Immediate 'ready' spam from demoted Slot 2 must NOT reopen P2P in the active session
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('relay');

    client.dispose();
    host.dispose();
  });

  it('does not self-retrigger exportState in a tight loop when a custom LockstepSimHost exports an unverified gossip tick', async () => {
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
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    let latestSteppedTick = 0;
    let exportCalls = 0;
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const digest = createStateDigest(1, 2, 3, 4, 5);
    const customHost = {
      init() {
        latestSteppedTick = 0;
        queueMicrotask(() => {
          clientRef?.notifySimFrame(1, 0, 0, digest, 0);
        });
        return 1;
      },
      initFromSnapshot() {
        return 1;
      },
      setPaused() {},
      pushRemoteTick(_branchId: number, tick: number) {
        if (tick > latestSteppedTick) {
          latestSteppedTick = tick;
        }
        clientRef?.notifySimFrame(1, tick, 0, digest, 0);
      },
      pushRemoteCatchup() {},
      pushRemoteBranch() {},
      async exportState() {
        exportCalls += 1;
        if (exportCalls > 4) {
          throw new Error('Infinite self-retriggering exportState loop');
        }
        return {
          sessionId: 1,
          requestId: exportCalls,
          tick: latestSteppedTick,
          branchId: 0,
          minReplayableTick: 0,
          maxRecordedTick: latestSteppedTick,
          hashes: digest,
          snapshot: new Uint8Array([1, 2, 3, 4]),
        };
      },
      getTelemetry() {
        return null;
      },
    };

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
          const dc: RtcDataChannelLike = {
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
          dcBox.dc = dc;
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          dcBox.dc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    const sentUploads: number[] = [];
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(customHost, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      heartbeatIntervalTicks: 2,
      snapshotUploadIntervalTicks: 2,
      autoUploadSnapshots: true,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'custom-host-arena',
              slot: 1,
              playerUid: 'uid-1',
              sessionToken: '1'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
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
              matchStatus: 0,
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
          send(data) {
            if (typeof data !== 'string') {
              const decoded = ARENA_PROTOCOL.decodeClientWsFrameTagged(
                data instanceof Uint8Array ? data : new Uint8Array(data),
                arenaCfg,
              );
              if (decoded.kind === 'core' && decoded.frame.type === 'snapshotUpload') {
                sentUploads.push(decoded.frame.tick);
              }
            }
          },
          close() {},
        };
      },
    });
    clientRef = client;
    await client.connect('custom-host-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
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
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'answer',
        payload: new TextEncoder().encode('answer:2'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    // Peer 2 gossips ticks 1..3 -> customHost steps to tick 3
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            { tick: 1, commands: [] },
            { tick: 2, commands: [] },
            { tick: 3, commands: [] },
          ],
        },
        arenaCfg,
      ),
    });

    // WS confirms ticks 1 & 2 while customHost.exportState() still returns tick 3 (> highestWsVerifiedTick = 2)
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [], arenaCfg).frame);
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 2, [], arenaCfg).frame);
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }

    // Must probe exportState ONCE, see tick 3 > highestWsVerifiedTick (2), and wait quietly for WS tick 3!
    expect(exportCalls).toBe(1);
    expect(sentUploads).toEqual([]);

    // Once WS confirms tick 3, deferred upload flushes cleanly with 1 more exportState call!
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 3, [], arenaCfg).frame);
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    expect(exportCalls).toBe(2);
    expect(sentUploads).toEqual([3]);

    client.dispose();
  });
});
