import { describe, expect, it } from 'vitest';
import { bytesToHex } from '@terribleturtles/ironstep/protocol';
import {
  resolveP2pPreference,
  summarizeNetTransport,
} from '@terribleturtles/ironstep/net';
import type {
  CreateRtcPeerConnectionFn,
  RoomSocketConnection,
  RoomSocketHandlers,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from '@terribleturtles/ironstep/net';
import { DirectSimHost } from '@terribleturtles/ironstep/runtime';
import type {
  RuntimeScheduler,
  RuntimeTimerHandle,
} from '@terribleturtles/ironstep/runtime';
import {
  INPUT_RIGHT,
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  createDefaultNullSwarmConfig,
} from '../sim/config.ts';
import type { PeerLinkState } from './roomClient.ts';
import {
  NULLSWARM_P2P_PRIVACY_NOTICE,
  NullSwarmRoomClient,
} from './roomClient.ts';
import { NULLSWARM_PROTOCOL_CODEC } from './protocol.ts';
import { writeNullSwarmConfigLE } from '../sim/codec.ts';
import { createNullSwarmSim } from '../sim/nullSwarmSim.ts';
import { verifyNswmReplay } from '../sim/replay.ts';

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

function createFakeRtcFactory(): CreateRtcPeerConnectionFn {
  const allPcs: PairPeerConnection[] = [];
  let nextId = 1;

  class PairPeerConnection implements RtcPeerConnectionLike {
    public readonly id: number;
    public connectionState = 'new';
    public iceConnectionState = 'new';
    public signalingState = 'stable';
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

    public createDataChannel(label: string): RtcDataChannelLike {
      const ch = new PairDataChannel(label);
      this.dc = ch;
      return ch;
    }

    public async createOffer(): Promise<RtcSessionDescriptionLike> {
      return { type: 'offer', sdp: `offer:${this.id}` };
    }

    public async createAnswer(): Promise<RtcSessionDescriptionLike> {
      return { type: 'answer', sdp: `answer:${this.id}` };
    }

    public async setLocalDescription(): Promise<void> {
      // No-op in headless harness
    }

    public async setRemoteDescription(
      desc: RtcSessionDescriptionLike,
    ): Promise<void> {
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

  return () => new PairPeerConnection(nextId++);
}

class SyncFakeScheduler implements RuntimeScheduler {
  public currentMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

  public now(): number {
    return this.currentMs;
  }

  public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, {
      dueMs: this.currentMs + Math.max(0, delayMs),
      cb: callback,
    });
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

async function flushMicrotasks(count = 24): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

describe('NullSwarmRoomClient opt-in P2P preferences and transport summary', () => {
  it('defaults P2P to off and honors ?p2p=1/0 overrides over localStorage', () => {
    expect(resolveP2pPreference('', null)).toBe(false);
    expect(resolveP2pPreference('', '0')).toBe(false);
    expect(resolveP2pPreference('', '1')).toBe(true);
    expect(resolveP2pPreference('?p2p=1', null)).toBe(true);
    expect(resolveP2pPreference('?p2p=true', '0')).toBe(true);
    expect(resolveP2pPreference('?p2p=0', '1')).toBe(false);
    expect(resolveP2pPreference('?p2p=false', '1')).toBe(false);
    expect(NULLSWARM_P2P_PRIVACY_NOTICE).toContain('IP');
  });

  it('summarizes RELAY, P2P, P2P · MIX, and spectator Relay clamping accurately', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 3,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const baseState = {
      phase: 'connected' as const,
      roomId: 'null-p2p1',
      slot: 1,
      role: 'host' as const,
      playerUid: 'uid-1',
      connectedPlayerCount: 3,
      connectedMask: 0b111,
      uploaderSlot: 1,
      seed: 1337,
      config: cfg,
      branchId: 0,
      serverTick: 10,
      appliedTick: 10,
      paused: false,
      pausedBySlot: 0,
      matchStatus: MATCH_STATUS_ACTIVE,
      spectatorCount: 0,
      players: [],
      usedSnapshotFallback: false,
      hydratedSnapshotTick: null,
      latestSafeSpots: [],
      rewindProposal: null,
      desyncAlert: null,
      lobby: { inLobby: false, readyMask: 0, countdownMs: 0, countdownSyncedAtMs: 0 },
      lastError: null,
    };

    const fullP2pPeers: readonly PeerLinkState[] = [
      { slot: 1, connected: true, status: 'nominal', transport: 'p2p', rttMs: 12, jitterMs: 2, lastConfirmedTick: 10, ticksBehind: 0 },
      { slot: 2, connected: true, status: 'nominal', transport: 'p2p', rttMs: 18, jitterMs: 3, lastConfirmedTick: 10, ticksBehind: 0 },
      { slot: 3, connected: true, status: 'nominal', transport: 'p2p', rttMs: 24, jitterMs: 4, lastConfirmedTick: 10, ticksBehind: 0 },
    ];
    expect(
      summarizeNetTransport(baseState, fullP2pPeers, { p2pEnabled: true }),
    ).toMatchObject({
      mode: 'p2p',
      label: 'P2P',
      p2pPeerCount: 2,
      remotePeerCount: 2,
      maxRttMs: 24,
    });

    const mixedPeers: readonly PeerLinkState[] = [
      { slot: 1, connected: true, status: 'nominal', transport: 'p2p', rttMs: 12, jitterMs: 2, lastConfirmedTick: 10, ticksBehind: 0 },
      { slot: 2, connected: true, status: 'nominal', transport: 'p2p', rttMs: 18, jitterMs: 3, lastConfirmedTick: 10, ticksBehind: 0 },
      { slot: 3, connected: true, status: 'nominal', transport: 'relay', rttMs: 0, jitterMs: 0, lastConfirmedTick: 10, ticksBehind: 0 },
    ];
    expect(
      summarizeNetTransport(baseState, mixedPeers, { p2pEnabled: true }),
    ).toMatchObject({
      mode: 'mixed',
      label: 'P2P · MIX',
      p2pPeerCount: 1,
      remotePeerCount: 2,
    });

    expect(
      summarizeNetTransport(baseState, fullP2pPeers, { p2pEnabled: false })
        .mode,
    ).toBe('relay');
    expect(
      summarizeNetTransport(
        { ...baseState, role: 'spectator', slot: 0 },
        fullP2pPeers,
        { p2pEnabled: true },
      ).mode,
    ).toBe('relay');
  });

  it('connects 2P Null Swarm over opt-in P2P, toggles live fallback to Relay, clamps spectators, and exports verifiable .nswm', async () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const cfgHex = bytesToHex(writeNullSwarmConfigLE(cfg));
    const seed = 4242;
    const createPc = createFakeRtcFactory();

    const sched1 = new SyncFakeScheduler();
    const sched2 = new SyncFakeScheduler();
    const clientRefs: { 1?: NullSwarmRoomClient; 2?: NullSwarmRoomClient } = {};

    const host1 = new DirectSimHost(createNullSwarmSim(), {
      scheduler: sched1,
      tickHz: SIM_TICK_HZ,
      onConfirmedTick: (ev) => {
        clientRefs[1]?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          MATCH_STATUS_ACTIVE,
        );
      },
      onFrame: (f, tel) => {
        clientRefs[1]?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          MATCH_STATUS_ACTIVE,
        );
      },
    });
    const host2 = new DirectSimHost(createNullSwarmSim(), {
      scheduler: sched2,
      tickHz: SIM_TICK_HZ,
      onConfirmedTick: (ev) => {
        clientRefs[2]?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          MATCH_STATUS_ACTIVE,
        );
      },
      onFrame: (f, tel) => {
        clientRefs[2]?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          MATCH_STATUS_ACTIVE,
        );
      },
    });

    const sockets = new Map<number, RoomSocketHandlers>();
    const pendingTickCmds = new Map<number, ReturnType<typeof NULLSWARM_PROTOCOL_CODEC.decodeClientWsFrame> extends never ? never : unknown[]>();
    let currentTick = 0;

    const makeFetch = (slot: 1 | 2) => async (input: string) => {
      if (input.includes('/join')) {
        return Response.json({
          roomId: 'null-p2p',
          slot,
          playerUid: `uid-${slot}`,
          sessionToken: `${slot}`.repeat(64),
          role: slot === 1 ? 'host' : 'guest',
          simVersion: SIM_VERSION,
          seed,
          configHex: cfgHex,
          branchId: 0,
          currentTick: 0,
          paused: false,
          matchStatus: MATCH_STATUS_ACTIVE,
          inLobby: false,
        });
      }
      const bundle = NULLSWARM_PROTOCOL_CODEC.encodeCatchupBundle({
        simVersion: SIM_VERSION,
        seed,
        config: cfg,
        branchId: 0,
        currentTick,
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        snapshot: null,
        tickCommands: [],
        safeSpots: [],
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
          const decoded = NULLSWARM_PROTOCOL_CODEC.decodeClientWsFrameTagged(bytes, cfg);
          if (decoded.kind === 'core' && decoded.frame.type === 'rtcSignal') {
            sockets.get(decoded.frame.toSlot)?.onMessage(
              NULLSWARM_PROTOCOL_CODEC.encodeServerRtcSignalFrame({
                branchId: decoded.frame.branchId,
                fromSlot: slot,
                signalKind: decoded.frame.signalKind,
                payload: decoded.frame.payload,
              }),
            );
          } else if (decoded.kind === 'core' && decoded.frame.type === 'commands') {
            const list = pendingTickCmds.get(slot) ?? [];
            list.push(...decoded.frame.packet.commands);
            pendingTickCmds.set(slot, list);
          }
        },
        close() {
          sockets.delete(slot);
        },
      };
    };

    const c1 = new NullSwarmRoomClient(host1, {
      p2p: { enabled: false, createPeerConnection: createPc },
      autoUploadSnapshots: false,
      fetchFn: makeFetch(1),
      openSocketFn: makeOpenSocket(1),
    });
    const c2 = new NullSwarmRoomClient(host2, {
      p2p: { enabled: false, createPeerConnection: createPc },
      autoUploadSnapshots: false,
      fetchFn: makeFetch(2),
      openSocketFn: makeOpenSocket(2),
    });
    clientRefs[1] = c1;
    clientRefs[2] = c2;

    expect(c1.isP2pEnabled()).toBe(false);
    expect(c2.isP2pEnabled()).toBe(false);

    await c1.connect('null-p2p');
    await c2.connect('null-p2p');

    sockets.get(1)?.onMessage(
      NULLSWARM_PROTOCOL_CODEC.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed,
        branchId: 0,
        currentTick: 0,
        config: cfg,
      }),
    );
    sockets.get(2)?.onMessage(
      NULLSWARM_PROTOCOL_CODEC.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: false,
        matchStatus: MATCH_STATUS_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed,
        branchId: 0,
        currentTick: 0,
        config: cfg,
      }),
    );
    await flushMicrotasks();

    expect(c1.hasFullP2pCoverage()).toBe(false);
    expect(
      summarizeNetTransport(c1.getState(), c1.getPeerLinkStates(), {
        p2pEnabled: c1.isP2pEnabled(),
      }).mode,
    ).toBe('relay');

    // Opt in on both peers -> real handshake completes -> P2P active!
    c1.setP2pEnabled(true);
    c2.setP2pEnabled(true);
    await flushMicrotasks(40);

    expect(c1.isP2pEnabled()).toBe(true);
    expect(c1.hasFullP2pCoverage()).toBe(true);
    expect(c2.hasFullP2pCoverage()).toBe(true);
    expect(
      summarizeNetTransport(c1.getState(), c1.getPeerLinkStates(), {
        p2pEnabled: c1.isP2pEnabled(),
      }).mode,
    ).toBe('p2p');

    // Send live input and commit canonical server ticks -> export .nswm and verify bit-identically
    expect(c1.sendInputByte(INPUT_RIGHT)).toBe(true);
    for (let t = 1; t <= 4; t++) {
      currentTick = t;
      const tickFrame = NULLSWARM_PROTOCOL_CODEC.encodeServerTickFrame(0, t, [], cfg).frame;
      sockets.get(1)?.onMessage(tickFrame);
      sockets.get(2)?.onMessage(tickFrame);
      sched1.advanceBy(40);
      sched2.advanceBy(40);
    }

    const exported = await c1.exportFullReplay();
    const verified = verifyNswmReplay(exported.bytes);
    expect(verified.verified).toBe(true);

    // Live toggle off on Guest -> both peers fall back cleanly to WS Relay
    c2.setP2pEnabled(false);
    await flushMicrotasks(24);
    expect(c2.isP2pEnabled()).toBe(false);
    expect(c2.hasFullP2pCoverage()).toBe(false);
    expect(c1.hasFullP2pCoverage()).toBe(false);
    expect(
      summarizeNetTransport(c1.getState(), c1.getPeerLinkStates(), {
        p2pEnabled: c1.isP2pEnabled(),
      }).mode,
    ).toBe('relay');

    c1.dispose();
    c2.dispose();
    host1.dispose();
    host2.dispose();
  });

  it('forwards notifySimError to LockstepClient so corrupt hydration falls back cleanly instead of hanging', async () => {
    const seed = 777;
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const badSnap = new Uint8Array(16);
    const catchupBytes = NULLSWARM_PROTOCOL_CODEC.encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed,
      config: cfg,
      branchId: 0,
      currentTick: 5,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: {
        tick: 2,
        branchId: 0,
        rootHash: 0xdeadbeef,
        stateBlob: badSnap,
      },
      tickCommands: [],
      safeSpots: [],
    });

    let clientRef: NullSwarmRoomClient | null = null;
    const simErrors: string[] = [];
    const sched = new SyncFakeScheduler();
    const host = new DirectSimHost(createNullSwarmSim(), {
      tickHz: SIM_TICK_HZ,
      scheduler: sched,
      onFrame: (frame, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          frame.meta.hud?.matchStatus ?? MATCH_STATUS_ACTIVE,
        );
      },
      onError: (msg) => {
        if (clientRef?.notifySimError(msg) === true) {
          return;
        }
        simErrors.push(msg);
      },
    });

    let catchupCalls = 0;
    const client = new NullSwarmRoomClient(host, {
      baseOrigin: 'http://nullswarm.test',
      syncMode: 'rollback',
      autoInputDelay: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'ns-err-fallback',
            slot: 1,
            role: 'host',
            sessionToken: 'ab'.repeat(32),
            playerUid: 'uid-host',
            simVersion: SIM_VERSION,
            seed,
            configHex: bytesToHex(writeNullSwarmConfigLE(cfg)),
            branchId: 0,
            currentTick: 5,
            paused: false,
            matchStatus: MATCH_STATUS_ACTIVE,
            inLobby: false,
          });
        }
        if (url.includes('/catchup')) {
          catchupCalls++;
          const body =
            catchupCalls === 1
              ? catchupBytes
              : NULLSWARM_PROTOCOL_CODEC.encodeCatchupBundle({
                  simVersion: SIM_VERSION,
                  seed,
                  config: cfg,
                  branchId: 0,
                  currentTick: 5,
                  paused: false,
                  matchStatus: MATCH_STATUS_ACTIVE,
                  snapshot: null,
                  tickCommands: [],
                  safeSpots: [],
                });
          return new Response(new Uint8Array(body), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response('not found', { status: 404 });
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        queueMicrotask(() => {
          handlers.onOpen();
          handlers.onMessage(
            NULLSWARM_PROTOCOL_CODEC.encodeServerWelcomeFrame({
              slot: 1,
              role: 'host',
              paused: false,
              matchStatus: MATCH_STATUS_ACTIVE,
              connectedMask: 0b01,
              uploaderSlot: 1,
              seed,
              branchId: 0,
              currentTick: 5,
              config: cfg,
            }),
          );
        });
        return {
          send: () => {},
          close: () => {},
        };
      },
    });
    clientRef = client;

    // Disconnected notifySimError returns false
    expect(client.notifySimError('not hydrating')).toBe(false);

    // Corrupt snapshot fails hydration -> notifySimError triggers automatic tick-0 fallback
    const connected = await client.connect('ns-err-fallback', { playerCount: 2 });
    expect(connected.phase).toBe('connected');
    expect(catchupCalls).toBe(2);
    expect(simErrors).toEqual([]);

    client.dispose();
    host.dispose();
  });
});
