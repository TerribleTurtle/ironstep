import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import type {
  RtcInputBundleEntry,
  RtcSignalKind,
  RtcTickBundleEntry,
} from '../protocol/index.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
} from '../sim/replayCodec.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkTransport,
} from '../sim/types.ts';
import {
  DEFAULT_RTC_STUN_SERVERS,
  RtcPeerMesh,
  defaultCreateRtcPeerConnection,
} from './rtcPeerMesh.ts';
import type {
  CreateRtcPeerConnectionFn,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
  RtcPeerMetrics,
  RtcSessionDescriptionLike,
} from './rtcPeerMesh.ts';

interface MeshConfig extends BaseSimConfig {
  readonly tickHz: 20;
}

interface MeshCmd extends BaseSimCommand {
  readonly value: number;
}

const MESH_CMD_CODEC = createCommandStreamCodec<MeshConfig, MeshCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 8) {
      throw new RangeError(`Invalid slot ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.value);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = r.readByte();
    const kind = r.readByte();
    const value = r.readZigZagI32();
    return { tick, seq, playerId, kind, value };
  },
});

const MESH_PROTOCOL = createLockstepProtocolCodec<MeshConfig, MeshCmd>({
  maxPlayers: 8,
  isValidMatchStatus: (raw): raw is number => raw === LOCKSTEP_MATCH_ACTIVE,
  encodeConfig: () => new Uint8Array([20]),
  decodeConfig: () => ({ tickHz: 20 }),
  encodeCommandPacket: MESH_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: MESH_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: MESH_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: MESH_CMD_CODEC.decodeTickCommands,
});

class MockDataChannel implements RtcDataChannelLike {
  public readonly label: string;
  public readonly init: RtcDataChannelInitLike | undefined;
  public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  public binaryType = 'arraybuffer';
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  public peer: MockDataChannel | null = null;
  public sentCount = 0;

  public constructor(label: string, init?: RtcDataChannelInitLike) {
    this.label = label;
    this.init = init;
  }

  public open(): void {
    if (this.readyState === 'closed' || this.readyState === 'open') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  public send(data: Uint8Array): void {
    if (this.readyState !== 'open') {
      throw new Error('DataChannel not open');
    }
    this.sentCount += 1;
    const peer = this.peer;
    if (peer !== null && peer.readyState === 'open') {
      peer.onmessage?.({ data: data.slice() });
    }
  }

  public close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class MockPeerConnection implements RtcPeerConnectionLike {
  public readonly id: number;
  public readonly ownerSlot: number;
  public readonly iceServers: readonly RtcIceServerConfig[];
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
  public localChannel: MockDataChannel | null = null;
  public addedCandidates: RtcIceCandidateLike[] = [];
  public closed = false;
  public remoteDesc: RtcSessionDescriptionLike | null = null;
  public localDesc: RtcSessionDescriptionLike | null = null;

  private readonly fabric: MockRtcFabric;

  public constructor(
    fabric: MockRtcFabric,
    id: number,
    ownerSlot: number,
    iceServers: readonly RtcIceServerConfig[],
  ) {
    this.fabric = fabric;
    this.id = id;
    this.ownerSlot = ownerSlot;
    this.iceServers = iceServers;
  }

  public createDataChannel(
    label: string,
    init?: RtcDataChannelInitLike,
  ): RtcDataChannelLike {
    const dc = new MockDataChannel(label, init);
    this.localChannel = dc;
    return dc;
  }

  public async createOffer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'offer', sdp: `offer:${this.id}` };
  }

  public async createAnswer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'answer', sdp: `answer:${this.id}` };
  }

  public async setLocalDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    this.localDesc = desc;
    // Emit a host Trickle ICE candidate immediately (never waiting for gathering complete)
    this.onicecandidate?.({
      candidate: {
        candidate: `candidate:host-${this.id} 1 udp 2122260223 127.0.0.1 5000${this.id} typ host`,
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });
  }

  public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    this.remoteDesc = desc;
    const remoteId = Number.parseInt(desc.sdp.split(':')[1] ?? '0', 10);
    if (desc.type === 'answer') {
      const remotePc = this.fabric.getConnection(remoteId);
      if (remotePc !== undefined) {
        this.fabric.maybeConnectPair(this, remotePc);
      }
    }
  }

  public async addIceCandidate(candidate: RtcIceCandidateLike): Promise<void> {
    if (this.remoteDesc === null) {
      throw new Error('addIceCandidate called before setRemoteDescription');
    }
    this.addedCandidates.push(candidate);
  }

  public failIce(): void {
    this.iceConnectionState = 'failed';
    this.connectionState = 'failed';
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();
  }

  public close(): void {
    this.closed = true;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    this.localChannel?.close();
  }
}

class MockRtcFabric {
  private nextId = 1;
  private readonly connections = new Map<number, MockPeerConnection>();
  public readonly blockedPairs = new Set<string>();
  public readonly createdBySlot = new Map<number, MockPeerConnection[]>();

  private pairKey(a: number, b: number): string {
    return a < b ? `${a}-${b}` : `${b}-${a}`;
  }

  public blockPair(slotA: number, slotB: number): void {
    this.blockedPairs.add(this.pairKey(slotA, slotB));
  }

  public getConnection(id: number): MockPeerConnection | undefined {
    return this.connections.get(id);
  }

  public createFactoryForSlot(slot: number): CreateRtcPeerConnectionFn {
    return (iceServers) => {
      const id = this.nextId++;
      const pc = new MockPeerConnection(this, id, slot, iceServers);
      this.connections.set(id, pc);
      const list = this.createdBySlot.get(slot) ?? [];
      list.push(pc);
      this.createdBySlot.set(slot, list);
      return pc;
    };
  }

  public maybeConnectPair(
    offerer: MockPeerConnection,
    answerer: MockPeerConnection,
  ): void {
    if (
      offerer.closed ||
      answerer.closed ||
      this.blockedPairs.has(this.pairKey(offerer.ownerSlot, answerer.ownerSlot))
    ) {
      return;
    }
    const offerDc = offerer.localChannel;
    if (offerDc === null) return;
    const answerDc = new MockDataChannel(offerDc.label, offerDc.init);
    answerer.localChannel = answerDc;
    offerDc.peer = answerDc;
    answerDc.peer = offerDc;

    offerer.connectionState = 'connected';
    offerer.iceConnectionState = 'connected';
    answerer.connectionState = 'connected';
    answerer.iceConnectionState = 'connected';
    answerer.ondatachannel?.({ channel: answerDc });
    offerDc.open();
    answerDc.open();
  }
}

class FakeTimerHub {
  public currentMs = 1000;
  private nextId = 1;
  private readonly timeouts = new Map<number, { dueMs: number; cb: () => void }>();
  private readonly intervals = new Map<
    number,
    { dueMs: number; intervalMs: number; cb: () => void }
  >();

  public now = (): number => this.currentMs;

  public scheduleTimeout = (cb: () => void, delayMs: number): (() => void) => {
    const id = this.nextId++;
    this.timeouts.set(id, { dueMs: this.currentMs + Math.max(0, delayMs), cb });
    return () => {
      this.timeouts.delete(id);
    };
  };

  public scheduleInterval = (cb: () => void, intervalMs: number): (() => void) => {
    const id = this.nextId++;
    this.intervals.set(id, {
      dueMs: this.currentMs + Math.max(1, intervalMs),
      intervalMs: Math.max(1, intervalMs),
      cb,
    });
    return () => {
      this.intervals.delete(id);
    };
  };

  public advanceBy(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let nextDue = Infinity;
      let kind: 'timeout' | 'interval' | null = null;
      let nextId = -1;
      for (const [id, entry] of this.timeouts) {
        if (entry.dueMs <= target && entry.dueMs < nextDue) {
          nextDue = entry.dueMs;
          kind = 'timeout';
          nextId = id;
        }
      }
      for (const [id, entry] of this.intervals) {
        if (entry.dueMs <= target && entry.dueMs < nextDue) {
          nextDue = entry.dueMs;
          kind = 'interval';
          nextId = id;
        }
      }
      if (kind === null) break;
      this.currentMs = nextDue;
      if (kind === 'timeout') {
        const entry = this.timeouts.get(nextId);
        this.timeouts.delete(nextId);
        entry?.cb();
      } else {
        const entry = this.intervals.get(nextId);
        if (entry !== undefined) {
          entry.dueMs = this.currentMs + entry.intervalMs;
          entry.cb();
        }
      }
    }
    this.currentMs = target;
  }
}

async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('RtcPeerMesh (2-4P glare-free unordered DataChannels, Trickle ICE & per-link fallback)', () => {
  it('establishes glare-free 3P full mesh with unordered DataChannels, Trickle ICE queueing, STUN/resolveIceServers, K-tick bundles, RTT probes, and window flush', async () => {
    const fabric = new MockRtcFabric();
    const timers = new FakeTimerHub();
    const cfg: MeshConfig = { tickHz: 20 };
    let activeBranchId = 0;
    const signalsLog: { from: number; to: number; kind: RtcSignalKind }[] = [];
    const customIceServers: readonly RtcIceServerConfig[] = [
      { urls: 'turn:turn.example.test:3478', username: 'u', credential: 'p' },
    ];

    const meshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();
    const transportEvents: { viewer: number; peer: number; transport: PeerLinkTransport }[] = [];
    const inputBundles: { receiver: number; sender: number; entries: readonly RtcInputBundleEntry<MeshCmd>[] }[] = [];
    const tickBundles: { receiver: number; sender: number; entries: readonly RtcTickBundleEntry<MeshCmd>[] }[] = [];
    const customFrames: { receiver: number; sender: number; opcode: number; payload: Uint8Array }[] = [];
    const metricUpdates: { viewer: number; metrics: RtcPeerMetrics }[] = [];

    for (const slot of [1, 2, 3]) {
      const mesh = new RtcPeerMesh<MeshConfig, MeshCmd>({
        localSlot: slot,
        branchId: 0,
        maxPlayers: 4,
        redundancyK: 4,
        ...(slot === 2
          ? { resolveIceServers: async () => customIceServers }
          : {}),
        createPeerConnection: fabric.createFactoryForSlot(slot),
        protocol: MESH_PROTOCOL,
        getConfig: () => cfg,
        now: timers.now,
        scheduleInterval: timers.scheduleInterval,
        scheduleTimeout: timers.scheduleTimeout,
        sendSignal: (toSlot, signalKind, payload) => {
          signalsLog.push({ from: slot, to: toSlot, kind: signalKind });
          const target = meshes.get(toSlot);
          target?.handleSignal({
            branchId: activeBranchId,
            fromSlot: slot,
            signalKind,
            payload,
          });
        },
        onPeerTransportChange: (peer, transport) => {
          transportEvents.push({ viewer: slot, peer, transport });
        },
        onPeerMetricsUpdated: (metrics) => {
          metricUpdates.push({ viewer: slot, metrics });
        },
        onInputBundle: (sender, entries) => {
          inputBundles.push({ receiver: slot, sender, entries });
        },
        onTickBundle: (sender, entries) => {
          tickBundles.push({ receiver: slot, sender, entries });
        },
        onCustomFrame: (sender, opcode, payload) => {
          customFrames.push({ receiver: slot, sender, opcode, payload });
        },
      });
      meshes.set(slot, mesh);
    }

    const mask3P = 0b111;
    meshes.get(1)!.syncPeers(mask3P);
    meshes.get(2)!.syncPeers(mask3P);
    meshes.get(3)!.syncPeers(mask3P);
    await flushMicrotasks();

    // Every pair (1-2, 1-3, 2-3) must be open with lower slot initiating offers only (0 glare)
    const offers = signalsLog.filter((s) => s.kind === 'offer');
    expect(offers.every((o) => o.from < o.to)).toBe(true);
    expect(offers).toHaveLength(3);

    for (const slot of [1, 2, 3]) {
      const mesh = meshes.get(slot)!;
      const others = [1, 2, 3].filter((s) => s !== slot);
      expect(mesh.getOpenPeerSlots()).toEqual(others);
      expect(mesh.hasFullCoverage(others)).toBe(true);
    }

    // Slot 1 used DEFAULT_RTC_STUN_SERVERS; Slot 2 used async resolveIceServers()
    const slot1Pcs = fabric.createdBySlot.get(1) ?? [];
    const slot2Pcs = fabric.createdBySlot.get(2) ?? [];
    expect(slot1Pcs[0]?.iceServers).toEqual(DEFAULT_RTC_STUN_SERVERS);
    expect(slot1Pcs[0]?.localChannel?.init).toEqual({ ordered: false, maxRetransmits: 0 });
    expect(slot2Pcs[0]?.iceServers).toEqual(customIceServers);
    // Trickle ICE candidates were queued until setRemoteDescription and then applied cleanly
    expect(slot1Pcs[0]?.addedCandidates.length).toBeGreaterThanOrEqual(1);
    expect(slot2Pcs[0]?.addedCandidates.length).toBeGreaterThanOrEqual(1);

    // K-tick redundant input bundle broadcast (K = 4)
    for (let t = 1; t <= 5; t += 1) {
      const sent = meshes.get(1)!.recordAndBroadcastLocalInput(t, [
        { tick: t, seq: 0, playerId: 1, kind: 1, value: t * 10 },
      ]);
      expect(sent).toBe(2);
    }
    const lastForP2 = inputBundles.filter((b) => b.receiver === 2).at(-1);
    expect(lastForP2?.sender).toBe(1);
    expect(lastForP2?.entries.map((e) => e.tick)).toEqual([2, 3, 4, 5]);

    // Verified tick-tail gossip (0xd2)
    expect(
      meshes.get(2)!.recordAndGossipAuthoritativeTick(7, [
        { tick: 7, seq: 0, playerId: 1, kind: 1, value: 77 },
      ]),
    ).toBe(2);
    const p3Gossip = tickBundles.filter((b) => b.receiver === 3).at(-1);
    expect(p3Gossip?.sender).toBe(2);
    expect(p3Gossip?.entries).toHaveLength(1);
    expect(p3Gossip?.entries[0]?.tick).toBe(7);

    // Custom frame unicast + broadcast (0xd5)
    expect(meshes.get(1)!.sendCustomFrame(0x7a, new Uint8Array([9, 8, 7]), 3)).toBe(1);
    expect(customFrames).toHaveLength(1);
    expect(customFrames[0]?.receiver).toBe(3);
    expect(customFrames[0]?.opcode).toBe(0x7a);
    expect(Array.from(customFrames[0]?.payload ?? [])).toEqual([9, 8, 7]);

    // Periodic P2P RTT probes (0xd3 / 0xd4) update peer metrics
    timers.advanceBy(1100);
    expect(metricUpdates.length).toBeGreaterThan(0);

    // flushWindows(nextBranchId) clears K-tick sliding windows WITHOUT tearing down healthy RTCPeerConnections
    activeBranchId = 2;
    meshes.get(1)!.flushWindows(2);
    meshes.get(2)!.flushWindows(2);
    meshes.get(3)!.flushWindows(2);
    expect(meshes.get(1)!.getOpenPeerSlots()).toEqual([2, 3]);
    expect(slot1Pcs.every((pc) => !pc.closed)).toBe(true);
    // Next input bundle on branch 2 carries ONLY tick 1 (old branch 0 entries flushed!)
    expect(
      meshes.get(1)!.recordAndBroadcastLocalInput(1, [
        { tick: 1, seq: 0, playerId: 1, kind: 1, value: 99 },
      ]),
    ).toBe(2);
    const afterFlush = inputBundles.filter((b) => b.receiver === 2).at(-1);
    expect(afterFlush?.entries.map((e) => e.tick)).toEqual([1]);

    // Clean dispose emits 'bye' and transitions peers back to relay
    meshes.get(3)!.dispose(true);
    expect(meshes.get(1)!.getPeerTransport(3)).toBe('relay');
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(
      transportEvents.some((e) => e.viewer === 1 && e.peer === 3 && e.transport === 'relay'),
    ).toBe(true);

    meshes.get(1)!.dispose(false);
    meshes.get(2)!.dispose(false);
  });

  it('falls back per-link to WS relay on NAT timeout or ICE failure without disrupting healthy peers, and stays relay when RTCPeerConnection is unavailable', async () => {
    // 1. Default factory in headless Node returns null (safe relay fallback)
    expect(defaultCreateRtcPeerConnection(DEFAULT_RTC_STUN_SERVERS)).toBeNull();

    // 2. 3P mesh where 1<->3 NAT-fails (connect timeout) while 1<->2 and 2<->3 succeed
    const fabric = new MockRtcFabric();
    fabric.blockPair(1, 3);
    const timers = new FakeTimerHub();
    const cfg: MeshConfig = { tickHz: 20 };
    const meshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();

    for (const slot of [1, 2, 3]) {
      meshes.set(
        slot,
        new RtcPeerMesh<MeshConfig, MeshCmd>({
          localSlot: slot,
          branchId: 0,
          connectTimeoutMs: 2000,
          createPeerConnection: fabric.createFactoryForSlot(slot),
          protocol: MESH_PROTOCOL,
          getConfig: () => cfg,
          now: timers.now,
          scheduleInterval: timers.scheduleInterval,
          scheduleTimeout: timers.scheduleTimeout,
          sendSignal: (toSlot, signalKind, payload) => {
            meshes.get(toSlot)?.handleSignal({
              branchId: 0,
              fromSlot: slot,
              signalKind,
              payload,
            });
          },
        }),
      );
    }

    for (const slot of [1, 2, 3]) {
      meshes.get(slot)!.syncPeers(0b111);
    }
    await flushMicrotasks();

    // 1<->2 and 2<->3 are open; 1<->3 is stuck connecting until connectTimeoutMs
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(1)!.getPeerTransport(3)).toBe('relay');
    expect(meshes.get(1)!.hasFullCoverage([2, 3])).toBe(false);
    expect(meshes.get(2)!.hasFullCoverage([1, 3])).toBe(true);

    timers.advanceBy(2100);
    // Link 1<->3 timed out and closed cleanly while 1<->2 stays P2P!
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(1)!.getPeerTransport(3)).toBe('relay');

    // Now simulate mid-match ICE failure on 1<->2 -> falls back cleanly to relay
    const p1ToP2Pc = (fabric.createdBySlot.get(1) ?? []).find((pc) => !pc.closed);
    expect(p1ToP2Pc).toBeDefined();
    p1ToP2Pc?.failIce();
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('relay');
    expect(meshes.get(1)!.hasAnyOpenPeer()).toBe(false);

    for (const mesh of meshes.values()) {
      mesh.dispose(false);
    }
  });

  it('renegotiates cleanly when lower slot disables/re-enables P2P or supersedes without bye, and emits relay when re-offer drops an open link', async () => {
    const fabric = new MockRtcFabric();
    const timers = new FakeTimerHub();
    const cfg: MeshConfig = { tickHz: 20 };
    const meshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();
    const transportEvents: { viewer: number; peer: number; transport: PeerLinkTransport }[] = [];

    const makeMesh = (slot: 1 | 2): RtcPeerMesh<MeshConfig, MeshCmd> =>
      new RtcPeerMesh<MeshConfig, MeshCmd>({
        localSlot: slot,
        branchId: 0,
        maxPlayers: 4,
        createPeerConnection: fabric.createFactoryForSlot(slot),
        protocol: MESH_PROTOCOL,
        getConfig: () => cfg,
        now: timers.now,
        scheduleInterval: timers.scheduleInterval,
        scheduleTimeout: timers.scheduleTimeout,
        sendSignal: (toSlot, signalKind, payload) => {
          meshes.get(toSlot)?.handleSignal({
            branchId: 0,
            fromSlot: slot,
            signalKind,
            payload,
          });
        },
        onPeerTransportChange: (peer, transport) => {
          transportEvents.push({ viewer: slot, peer, transport });
        },
      });

    meshes.set(1, makeMesh(1));
    meshes.set(2, makeMesh(2));
    meshes.get(1)!.syncPeers(0b11);
    meshes.get(2)!.syncPeers(0b11);
    await flushMicrotasks();

    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('p2p');

    // 1. Lower slot (slot 1) toggles P2P OFF (sends 'bye'), slot 2 receives syncPeers while slot 1 is off,
    //    then slot 1 toggles P2P back ON with a fresh RtcPeerMesh -> MUST renegotiate to 'p2p' (no deadlock!)
    meshes.get(1)!.dispose(true);
    meshes.delete(1);
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('relay');
    meshes.get(2)!.syncPeers(0b11);

    meshes.set(1, makeMesh(1));
    meshes.get(1)!.syncPeers(0b11);
    await flushMicrotasks();
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('p2p');

    // 2. Lower slot reconnects via silent WS supersede (fresh mesh WITHOUT sending 'bye') while slot 2 is still 'open'
    transportEvents.length = 0;
    meshes.get(1)!.dispose(false);
    meshes.set(1, makeMesh(1));
    meshes.get(1)!.syncPeers(0b11);
    await flushMicrotasks();
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('p2p');
    expect(
      transportEvents.some((e) => e.viewer === 2 && e.peer === 1 && e.transport === 'relay'),
    ).toBe(true);
    expect(
      transportEvents.some((e) => e.viewer === 2 && e.peer === 1 && e.transport === 'p2p'),
    ).toBe(true);

    // 3. Re-offer from lower slot while link is 'open' that subsequently fails MUST emit 'relay' immediately
    transportEvents.length = 0;
    fabric.blockPair(1, 2);
    meshes.get(2)!.handleSignal({
      branchId: 0,
      fromSlot: 1,
      signalKind: 'offer',
      payload: new TextEncoder().encode('offer:999999'),
    });
    await flushMicrotasks();
    timers.advanceBy(9000);
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('relay');
    expect(
      transportEvents.some((e) => e.viewer === 2 && e.peer === 1 && e.transport === 'relay'),
    ).toBe(true);

    meshes.get(1)?.dispose(false);
    meshes.get(2)?.dispose(false);
  });

  it('resets RTT/jitter EMA and activity fields when peer resources reset on fallback or renegotiation', async () => {
    const timers = new FakeTimerHub();
    const fabric = new MockRtcFabric();
    const cfg: MeshConfig = { tickHz: 20 };
    const meshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();

    const makeMesh = (slot: 1 | 2): RtcPeerMesh<MeshConfig, MeshCmd> =>
      new RtcPeerMesh<MeshConfig, MeshCmd>({
        localSlot: slot,
        branchId: 0,
        maxPlayers: 4,
        pingIntervalMs: 100,
        createPeerConnection: fabric.createFactoryForSlot(slot),
        protocol: MESH_PROTOCOL,
        getConfig: () => cfg,
        now: timers.now,
        scheduleInterval: timers.scheduleInterval,
        scheduleTimeout: timers.scheduleTimeout,
        sendSignal: (toSlot, signalKind, payload) => {
          meshes.get(toSlot)?.handleSignal({
            branchId: 0,
            fromSlot: slot,
            signalKind,
            payload,
          });
        },
      });

    meshes.set(1, makeMesh(1));
    meshes.set(2, makeMesh(2));
    meshes.get(1)!.syncPeers(0b11);
    meshes.get(2)!.syncPeers(0b11);
    await flushMicrotasks();

    const m1 = meshes.get(1)!;
    const m2 = meshes.get(2)!;
    timers.advanceBy(100);
    const slot1Dc = fabric.createdBySlot.get(1)?.[0]?.localChannel ?? null;
    expect(slot1Dc).not.toBeNull();
    slot1Dc!.onmessage?.({
      data: MESH_PROTOCOL.encodeRtcPongFrame({
        branchId: 0,
        senderSlot: 2,
        seq: 1,
        clientSendMs: (timers.now() - 120) >>> 0,
      }),
    });
    slot1Dc!.onmessage?.({
      data: MESH_PROTOCOL.encodeRtcPongFrame({
        branchId: 0,
        senderSlot: 2,
        seq: 2,
        clientSendMs: (timers.now() - 20) >>> 0,
      }),
    });

    const beforeReset = m1.getPeerMetrics(2);
    expect(beforeReset).not.toBeNull();
    expect(beforeReset!.rttMs).toBeGreaterThan(0);
    expect(beforeReset!.jitterMs).toBeGreaterThan(0);
    expect(beforeReset!.lastActivityMs).toBeGreaterThan(0);

    // Force peer 2 fallback (resets peer resources)
    slot1Dc!.onclose?.();
    const afterReset = m1.getPeerMetrics(2);
    expect(afterReset).not.toBeNull();
    expect(afterReset!.rttMs).toBe(0);
    expect(afterReset!.jitterMs).toBe(0);
    expect(afterReset!.lastActivityMs).toBe(0);

    m1.dispose(false);
    m2.dispose(false);
  });

  it('defaultCreateRtcPeerConnection nulls native PC and DataChannel event handlers on close()', () => {
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    const nativePcs: FakeNativePc[] = [];
    let nativeDcRef: FakeNativeDc | null = null;

    class FakeNativeDc {
      public readonly label: string;
      public readonly readyState = 'open' as const;
      public binaryType = 'arraybuffer';
      public onopen: (() => void) | null = null;
      public onclose: (() => void) | null = null;
      public onerror: ((e: unknown) => void) | null = null;
      public onmessage: ((e: { readonly data: unknown }) => void) | null = null;
      public closed = false;
      public constructor(label: string) {
        this.label = label;
      }
      public send(_data: ArrayBuffer): void {}
      public close(): void {
        this.closed = true;
      }
    }

    class FakeNativePc {
      public readonly connectionState = 'connected';
      public readonly iceConnectionState = 'connected';
      public onicecandidate: ((e: { readonly candidate: unknown }) => void) | null = null;
      public ondatachannel: ((e: { readonly channel: unknown }) => void) | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public closed = false;
      public constructor(_cfg?: unknown) {
        nativePcs.push(this);
      }
      public createDataChannel(label: string): FakeNativeDc {
        const dc = new FakeNativeDc(label);
        nativeDcRef = dc;
        return dc;
      }
      public async createOffer(): Promise<{ readonly sdp: string }> {
        return { sdp: 'offer' };
      }
      public async createAnswer(): Promise<{ readonly sdp: string }> {
        return { sdp: 'answer' };
      }
      public async setLocalDescription(): Promise<void> {}
      public async setRemoteDescription(): Promise<void> {}
      public async addIceCandidate(): Promise<void> {}
      public close(): void {
        this.closed = true;
      }
    }

    Object.defineProperty(globalThis, 'RTCPeerConnection', {
      value: FakeNativePc,
      configurable: true,
      writable: true,
    });

    try {
      const pc = defaultCreateRtcPeerConnection(DEFAULT_RTC_STUN_SERVERS);
      expect(pc).not.toBeNull();
      const dc = pc!.createDataChannel('ironstep');
      const nativePcRef = nativePcs[0]!;

      expect(nativePcRef!.onicecandidate).not.toBeNull();
      expect(nativePcRef!.ondatachannel).not.toBeNull();
      expect(nativePcRef!.onconnectionstatechange).not.toBeNull();
      expect(nativePcRef!.oniceconnectionstatechange).not.toBeNull();
      expect(nativeDcRef!.onopen).not.toBeNull();
      expect(nativeDcRef!.onclose).not.toBeNull();
      expect(nativeDcRef!.onerror).not.toBeNull();
      expect(nativeDcRef!.onmessage).not.toBeNull();

      dc.close();
      expect(nativeDcRef!.closed).toBe(true);
      expect(nativeDcRef!.onopen).toBeNull();
      expect(nativeDcRef!.onclose).toBeNull();
      expect(nativeDcRef!.onerror).toBeNull();
      expect(nativeDcRef!.onmessage).toBeNull();

      pc!.close();
      expect(nativePcRef!.closed).toBe(true);
      expect(nativePcRef!.onicecandidate).toBeNull();
      expect(nativePcRef!.ondatachannel).toBeNull();
      expect(nativePcRef!.onconnectionstatechange).toBeNull();
      expect(nativePcRef!.oniceconnectionstatechange).toBeNull();
    } finally {
      if (origDesc !== undefined) {
        Object.defineProperty(globalThis, 'RTCPeerConnection', origDesc);
      } else {
        Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
      }
    }
  });

  it('bounds hanging resolveIceServers() with a timeout fallback to STUN and ignores unsolicited ready on already open peers', async () => {
    const fabric = new MockRtcFabric();
    const timers = new FakeTimerHub();
    const cfg: MeshConfig = { tickHz: 20 };
    const meshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();
    const transportEvents: { viewer: number; peer: number; transport: PeerLinkTransport }[] = [];

    // Slot 1 has a hanging resolveIceServers() that never settles
    for (const slot of [1, 2] as const) {
      meshes.set(
        slot,
        new RtcPeerMesh<MeshConfig, MeshCmd>({
          localSlot: slot,
          branchId: 0,
          connectTimeoutMs: 4000,
          ...(slot === 1
            ? { resolveIceServers: () => new Promise<readonly RtcIceServerConfig[]>(() => {}) }
            : {}),
          createPeerConnection: fabric.createFactoryForSlot(slot),
          protocol: MESH_PROTOCOL,
          getConfig: () => cfg,
          now: timers.now,
          scheduleInterval: timers.scheduleInterval,
          scheduleTimeout: timers.scheduleTimeout,
          sendSignal: (toSlot, signalKind, payload) => {
            meshes.get(toSlot)?.handleSignal({
              branchId: 0,
              fromSlot: slot,
              signalKind,
              payload,
            });
          },
          onPeerTransportChange: (peer, transport) => {
            transportEvents.push({ viewer: slot, peer, transport });
          },
        }),
      );
    }

    meshes.get(1)!.syncPeers(0b11);
    meshes.get(2)!.syncPeers(0b11);
    await flushMicrotasks();
    // Still waiting on resolveIceServers timeout at t=0
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('relay');

    // Advancing past the ICE resolver timeout falls back to DEFAULT_RTC_STUN_SERVERS and opens P2P!
    timers.advanceBy(2500);
    await flushMicrotasks();
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('p2p');
    expect(fabric.createdBySlot.get(1)?.[0]?.iceServers).toEqual(DEFAULT_RTC_STUN_SERVERS);

    // Unsolicited 'ready' sent to already 'open' peers (in either direction) MUST NOT tear down the live DataChannel
    const pcCountSlot1Before = fabric.createdBySlot.get(1)?.length ?? 0;
    const pcCountSlot2Before = fabric.createdBySlot.get(2)?.length ?? 0;
    transportEvents.length = 0;

    meshes.get(1)!.handleSignal({
      branchId: 0,
      fromSlot: 2,
      signalKind: 'ready',
      payload: new Uint8Array(0),
    });
    meshes.get(2)!.handleSignal({
      branchId: 0,
      fromSlot: 1,
      signalKind: 'ready',
      payload: new Uint8Array(0),
    });
    await flushMicrotasks();

    timers.advanceBy(3000);
    await flushMicrotasks();

    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('p2p');
    expect(transportEvents).toEqual([]);
    expect(fabric.createdBySlot.get(1)?.length).toBe(pcCountSlot1Before);
    expect(fabric.createdBySlot.get(2)?.length).toBe(pcCountSlot2Before);
    expect(fabric.createdBySlot.get(1)?.[0]?.closed).toBe(false);
    expect(fabric.createdBySlot.get(2)?.[0]?.closed).toBe(false);

    meshes.get(1)!.dispose(false);
    meshes.get(2)!.dispose(false);
  });

  it('recovers P2P when a higher slot silently reloads/supersedes its WebSocket without bye while the lower slot still appears open or connecting', async () => {
    const fabric = new MockRtcFabric();
    const timers = new FakeTimerHub();
    const cfg: MeshConfig = { tickHz: 20 };
    const meshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();
    const receivedOnSlot1: RtcInputBundleEntry<MeshCmd>[] = [];

    const makeMesh = (slot: 1 | 2): RtcPeerMesh<MeshConfig, MeshCmd> =>
      new RtcPeerMesh<MeshConfig, MeshCmd>({
        localSlot: slot,
        branchId: 0,
        pingIntervalMs: 500,
        connectTimeoutMs: 4000,
        createPeerConnection: fabric.createFactoryForSlot(slot),
        protocol: MESH_PROTOCOL,
        getConfig: () => cfg,
        now: timers.now,
        scheduleInterval: timers.scheduleInterval,
        scheduleTimeout: timers.scheduleTimeout,
        sendSignal: (toSlot, signalKind, payload) => {
          meshes.get(toSlot)?.handleSignal({
            branchId: 0,
            fromSlot: slot,
            signalKind,
            payload,
          });
        },
        ...(slot === 1
          ? {
              onInputBundle: (_sender, entries) => {
                receivedOnSlot1.push(...entries);
              },
            }
          : {}),
      });

    meshes.set(1, makeMesh(1));
    meshes.set(2, makeMesh(2));
    meshes.get(1)!.syncPeers(0b11);
    meshes.get(2)!.syncPeers(0b11);
    await flushMicrotasks();
    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(meshes.get(2)!.getPeerTransport(1)).toBe('p2p');

    // Simulate Slot 2 reloading its tab abruptly without flushing 'bye':
    // Slot 1's old DataChannel stays in zombie 'open' state while Slot 2's remote end disappears,
    // and Slot 2's new tab boots a fresh RtcPeerMesh that announces a 0-byte 'ready'.
    const slot1ZombieDc = fabric.createdBySlot.get(1)?.[0]?.localChannel ?? null;
    expect(slot1ZombieDc).not.toBeNull();
    slot1ZombieDc!.peer = null;

    const reloadedSlot2 = makeMesh(2);
    meshes.set(2, reloadedSlot2);
    reloadedSlot2.syncPeers(0b11);
    await flushMicrotasks();

    // Advance past the liveness probe timeout so Slot 1 detects the unresponsive zombie DataChannel and renegotiates!
    timers.advanceBy(1200);
    await flushMicrotasks();

    expect(meshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(reloadedSlot2.getPeerTransport(1)).toBe('p2p');

    reloadedSlot2.recordAndBroadcastLocalInput(10, [
      { tick: 10, seq: 0, playerId: 2, kind: 1, value: 77 },
    ]);
    expect(receivedOnSlot1).toHaveLength(1);
    expect(receivedOnSlot1[0]?.commands[0]?.value).toBe(77);

    meshes.get(1)!.dispose(false);
    reloadedSlot2.dispose(false);

    // Sub-case B: Slot 2 reloads and sends 'ready' while Slot 1 is mid-'connecting' to Slot 2's vanished previous tab
    let dropOfferToSlot2 = true;
    const connectingMeshes = new Map<number, RtcPeerMesh<MeshConfig, MeshCmd>>();
    const makeConnectingMesh = (slot: 1 | 2): RtcPeerMesh<MeshConfig, MeshCmd> =>
      new RtcPeerMesh<MeshConfig, MeshCmd>({
        localSlot: slot,
        branchId: 0,
        pingIntervalMs: 500,
        connectTimeoutMs: 2000,
        createPeerConnection: fabric.createFactoryForSlot(slot),
        protocol: MESH_PROTOCOL,
        getConfig: () => cfg,
        now: timers.now,
        scheduleInterval: timers.scheduleInterval,
        scheduleTimeout: timers.scheduleTimeout,
        sendSignal: (toSlot, signalKind, payload) => {
          if (slot === 1 && toSlot === 2 && signalKind === 'offer' && dropOfferToSlot2) {
            // Vanished Tab A never receives or answers the first offer
            return;
          }
          connectingMeshes.get(toSlot)?.handleSignal({
            branchId: 0,
            fromSlot: slot,
            signalKind,
            payload,
          });
        },
      });

    connectingMeshes.set(1, makeConnectingMesh(1));
    connectingMeshes.set(2, makeConnectingMesh(2));
    connectingMeshes.get(1)!.syncPeers(0b11);
    connectingMeshes.get(2)!.syncPeers(0b11);
    await flushMicrotasks();
    // Slot 1 is now stuck in 'connecting' waiting for vanished Tab A's answer
    expect(connectingMeshes.get(1)!.getPeerTransport(2)).toBe('relay');

    // Slot 2 reloads into Tab B and announces a fresh 0-byte 'ready' while Slot 1 is still 'connecting'
    dropOfferToSlot2 = false;
    const tabBSlot2 = makeConnectingMesh(2);
    connectingMeshes.set(2, tabBSlot2);
    tabBSlot2.syncPeers(0b11);
    await flushMicrotasks();

    // When Slot 1's stale offer to vanished Tab A hits connectTimeoutMs (2000ms), Slot 1 renegotiates with Tab B!
    timers.advanceBy(2500);
    await flushMicrotasks();
    expect(connectingMeshes.get(1)!.getPeerTransport(2)).toBe('p2p');
    expect(tabBSlot2.getPeerTransport(1)).toBe('p2p');

    connectingMeshes.get(1)!.dispose(false);
    tabBSlot2.dispose(false);
  });
});

// Keep BinaryReader/BinaryWriter referenced strictly via MESH_CMD_CODEC sanity check
void BinaryReader;
void BinaryWriter;
