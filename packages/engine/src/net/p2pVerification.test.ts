import { describe, expect, it } from 'vitest';
import {
  FNV1A_OFFSET_BASIS,
  Prng,
  RepeatLastCommandPredictor,
  createCommandStreamCodec,
  createStateDigest,
  digestsEqual,
  fnv1aU32,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/index.ts';
import {
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/index.ts';
import {
  DEFAULT_RTC_CONNECT_TIMEOUT_MS,
  DEFAULT_RTC_STUN_SERVERS,
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
} from './index.ts';
import type {
  CreateRtcPeerConnectionFn,
  LockstepSyncMode,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from './index.ts';
import {
  NodeRoomServer,
  createInMemoryPeerPair,
  openNodeSqliteRoomPort,
} from '../node/index.ts';

interface VerifyConfig extends BaseSimConfig {
  readonly tickHz: 20;
}

interface VerifyCmd extends BaseSimCommand {
  readonly delta: number;
}

class CounterSim implements SimModule<VerifyConfig, VerifyCmd, null, undefined> {
  public readonly simVersion = '0.1.0';
  private tick = 0;
  private sum = 0;

  public init(seed: number, _config: VerifyConfig): void {
    this.tick = 0;
    this.sum = seed & 0xffff;
  }

  public step(tick: number, commands: readonly VerifyCmd[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd !== undefined) {
        this.sum = (this.sum + cmd.delta * (cmd.playerId + 1)) | 0;
      }
    }
  }

  public hash(): StateDigest {
    const h0 = fnv1aU32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.sum);
    return createStateDigest(h0, this.sum >>> 0, 0, 0, 0);
  }

  public serializeInto(dest: Uint8Array): number {
    const dv = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
    dv.setUint32(0, this.tick, true);
    dv.setInt32(4, this.sum, true);
    return 8;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(8);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.tick = dv.getUint32(0, true);
    this.sum = dv.getInt32(4, true);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public getMaxSnapshotByteLength(): number {
    return 8;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public packRenderFrame(): PackedFrameMeta<null, undefined> {
    return {
      tick: this.tick,
      branchId: 0,
      activeUnits: 0,
      worldVersion: 0,
      worldDelta: null,
      hashes: this.hash(),
    };
  }
}

const VERIFY_CMD_CODEC = createCommandStreamCodec<VerifyConfig, VerifyCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 4 || cmd.kind !== 1) {
      throw new RangeError('Invalid verify command');
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.delta);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    return {
      tick,
      seq: idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0,
      playerId: r.readByte(),
      kind: r.readByte(),
      delta: r.readZigZagI32(),
    };
  },
});

const VERIFY_PROTOCOL = createLockstepProtocolCodec<VerifyConfig, VerifyCmd>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: () => new Uint8Array([20]),
  decodeConfig: () => ({ tickHz: 20 }),
  encodeCommandPacket: VERIFY_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: VERIFY_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: VERIFY_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: VERIFY_CMD_CODEC.decodeTickCommands,
});

class VirtualClock {
  public nowMs = 1000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { dueMs: number; intervalMs: number | null; cb: () => void }
  >();

  public readonly now = (): number => this.nowMs;

  public readonly scheduleTimeout = (cb: () => void, delayMs: number): (() => void) => {
    const id = this.nextId++;
    this.timers.set(id, {
      dueMs: this.nowMs + Math.max(0, delayMs),
      intervalMs: null,
      cb,
    });
    return () => {
      this.timers.delete(id);
    };
  };

  public readonly scheduleInterval = (cb: () => void, intervalMs: number): (() => void) => {
    const id = this.nextId++;
    const step = Math.max(1, intervalMs);
    this.timers.set(id, {
      dueMs: this.nowMs + step,
      intervalMs: step,
      cb,
    });
    return () => {
      this.timers.delete(id);
    };
  };

  public advanceBy(deltaMs: number): void {
    const target = this.nowMs + deltaMs;
    while (true) {
      let nextId = -1;
      let nextDue = target + 1;
      for (const [id, entry] of this.timers) {
        if (entry.dueMs <= target && entry.dueMs < nextDue) {
          nextDue = entry.dueMs;
          nextId = id;
        }
      }
      if (nextId === -1) break;
      const entry = this.timers.get(nextId);
      if (entry === undefined) continue;
      this.nowMs = entry.dueMs;
      if (entry.intervalMs !== null) {
        entry.dueMs = this.nowMs + entry.intervalMs;
      } else {
        this.timers.delete(nextId);
      }
      entry.cb();
    }
    this.nowMs = target;
  }
}

class HarnessDataChannel implements RtcDataChannelLike {
  public readonly label: string;
  public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  public binaryType = 'arraybuffer';
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  public peer: HarnessDataChannel | null = null;
  public onInterceptSend: ((data: Uint8Array) => Uint8Array | null) | null = null;
  public scheduleDeliver: ((payload: Uint8Array, deliver: () => void) => void) | null = null;

  public constructor(label: string) {
    this.label = label;
  }

  public open(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  public send(data: Uint8Array): void {
    if (this.readyState !== 'open' || this.peer === null || this.peer.readyState !== 'open') {
      return;
    }
    const payload = this.onInterceptSend !== null ? this.onInterceptSend(data) : data;
    if (payload === null) return;
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    const target = this.peer;
    if (this.scheduleDeliver !== null) {
      this.scheduleDeliver(copy, () => {
        if (target.readyState === 'open') {
          target.onmessage?.({ data: copy.buffer });
        }
      });
      return;
    }
    target.onmessage?.({ data: copy.buffer });
  }

  public close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    if (this.peer !== null && this.peer.readyState !== 'closed') {
      this.peer.readyState = 'closed';
      this.peer.onclose?.();
    }
  }
}

class HarnessRtcFabric {
  public readonly observedIceServers = new Map<number, (readonly RtcIceServerConfig[])[]>();
  public readonly channelsBySlot = new Map<number, HarnessDataChannel[]>();
  public blackholeNat = false;
  private nextId = 1;
  private readonly pcs = new Map<number, { slot: number; pc: HarnessPc }>();

  public createFactoryForSlot(slot: number): CreateRtcPeerConnectionFn {
    return (iceServers) => {
      const list = this.observedIceServers.get(slot) ?? [];
      list.push(iceServers);
      this.observedIceServers.set(slot, list);
      const id = this.nextId++;
      const pc = new HarnessPc(id, slot, this);
      this.pcs.set(id, { slot, pc });
      return pc;
    };
  }

  public getById(id: number): HarnessPc | undefined {
    return this.pcs.get(id)?.pc;
  }

  public getAllPcs(): readonly HarnessPc[] {
    return Array.from(this.pcs.values()).map((e) => e.pc);
  }

  public recordChannel(slot: number, dc: HarnessDataChannel): void {
    const list = this.channelsBySlot.get(slot) ?? [];
    list.push(dc);
    this.channelsBySlot.set(slot, list);
  }
}

class HarnessPc implements RtcPeerConnectionLike {
  public readonly id: number;
  public readonly slot: number;
  private readonly fabric: HarnessRtcFabric;
  public connectionState = 'new';
  public iceConnectionState = 'new';
  public closed = false;
  public onicecandidate: ((event: { readonly candidate: RtcIceCandidateLike | null }) => void) | null = null;
  public ondatachannel: ((event: { readonly channel: RtcDataChannelLike }) => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  private dc: HarnessDataChannel | null = null;
  private remotePcId: number | null = null;

  public constructor(id: number, slot: number, fabric: HarnessRtcFabric) {
    this.id = id;
    this.slot = slot;
    this.fabric = fabric;
  }

  public createDataChannel(label: string, _init?: RtcDataChannelInitLike): RtcDataChannelLike {
    const dc = new HarnessDataChannel(label);
    this.dc = dc;
    this.fabric.recordChannel(this.slot, dc);
    return dc;
  }

  public async createOffer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'offer', sdp: `offer:${this.id}` };
  }

  public async createAnswer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'answer', sdp: `answer:${this.id}` };
  }

  public async setLocalDescription(_desc: RtcSessionDescriptionLike): Promise<void> {
    this.onicecandidate?.({
      candidate: {
        candidate: `candidate:${this.id} 1 udp 2122260223 127.0.0.1 5000 typ host`,
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });
  }

  public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    const parts = desc.sdp.split(':');
    const peerId = Number(parts[1]);
    this.remotePcId = peerId;
    if (desc.type === 'answer' && !this.fabric.blackholeNat) {
      const remote = this.fabric.getById(peerId);
      if (remote !== undefined && this.dc !== null) {
        const remoteDc = new HarnessDataChannel(this.dc.label);
        remote.dc = remoteDc;
        this.fabric.recordChannel(remote.slot, remoteDc);
        this.dc.peer = remoteDc;
        remoteDc.peer = this.dc;
        remote.ondatachannel?.({ channel: remoteDc });
        this.connectionState = 'connected';
        this.iceConnectionState = 'connected';
        remote.connectionState = 'connected';
        remote.iceConnectionState = 'connected';
        this.dc.open();
        remoteDc.open();
      }
    }
  }

  public async addIceCandidate(_candidate: RtcIceCandidateLike): Promise<void> {
    void this.remotePcId;
  }

  public close(): void {
    this.closed = true;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    this.dc?.close();
  }
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('targeted WebRTC P2P verification (resolveIceServers, 8 s NAT fallback, p2pEnableTickGossip mismatch recovery)', () => {
  it('resolves custom TURN ICE servers, falls back cleanly after 8 s NAT timeout, and recovers canonical state on P2P tick-gossip hash mismatch', async () => {
    const clock = new VirtualClock();
    const fabric = new HarnessRtcFabric();
    const serverTimers = new Map<number, () => void>();
    let nextServerTimerId = 1;
    const server = new NodeRoomServer<VerifyConfig, VerifyCmd>({
      adapter: {
        protocol: VERIFY_PROTOCOL,
        activeMatchStatus: 0,
        simVersion: '0.1.0',
        defaultTickHz: 20,
        createDefaultConfig: () => ({ tickHz: 20 }),
        createRoomConfig: () => ({ tickHz: 20 }),
        getPlayerCount: () => 2,
        configsEqual: (a, b) => a.tickHz === b.tickHz,
        stampIngressCommand: (cmd, tick, seq, slot) => ({
          tick,
          seq,
          playerId: slot,
          kind: cmd.kind,
          delta: cmd.delta,
        }),
        inspectSnapshotHeader: () => ({ seed: 1337, tick: 0, config: { tickHz: 20 } }),
        encodeReplayCommandStream: VERIFY_CMD_CODEC.encodeReplayCommandStream,
      },
      parseJoinRequest: parseBaseJoinRoomRequest,
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      nowMs: clock.now,
      setTimer: (cb, delayMs) => {
        const id = nextServerTimerId++;
        serverTimers.set(id, clock.scheduleTimeout(cb, delayMs));
        return id;
      },
      clearTimer: (handle) => {
        if (typeof handle === 'number') {
          const cancel = serverTimers.get(handle);
          if (cancel !== undefined) {
            serverTimers.delete(handle);
            cancel();
          }
        }
      },
    });

    const adapter = createLockstepClientAdapter({
      protocol: VERIFY_PROTOCOL,
      createDefaultConfig: () => ({ tickHz: 20 }),
    });

    const turnServers: readonly RtcIceServerConfig[] = [
      {
        urls: 'turn:turn.example.invalid:3478?transport=udp',
        username: 'ephemeral-user',
        credential: 'ephemeral-pass',
      },
    ];

    // Optional per-client WS downstream delay so P2P gossip arrives ahead of canonical WS tick
    const wsDelayMs = new Map<number, number>([
      [1, 0],
      [2, 0],
    ]);

    const makePeer = (
      slotHint: number,
      p2pOpts: {
        readonly resolveIceServers?: () => Promise<readonly RtcIceServerConfig[]>;
        readonly connectTimeoutMs?: number;
      },
    ) => {
      const sim = new CounterSim();
      const bridge = createLockstepHostBridge({ defaultMatchStatus: 0 });
      const cancels = new Map<number, () => void>();
      let nextSchedId = 1;
      const host = new DirectSimHost(sim, {
        tickHz: 20,
        scheduler: {
          now: clock.now,
          setTimeout: (cb, ms) => {
            const id = nextSchedId++;
            cancels.set(id, clock.scheduleTimeout(cb, ms));
            return { id };
          },
          clearTimeout: (handle) => {
            const cancel = cancels.get(handle.id);
            if (cancel !== undefined) {
              cancels.delete(handle.id);
              cancel();
            }
          },
        },
        onFrame: (frame, tel) => bridge.onFrame(frame, tel),
        onConfirmedTick: (ev, tel) => bridge.onConfirmedTick(ev, tel),
      });
      const errors: string[] = [];
      const client = new LockstepClient(host, adapter, {
        baseOrigin: 'http://lab.local',
        fetchFn: async (input, init) => {
          const req = new Request(input, init);
          return (await server.handleApiFetch(req)) ?? new Response('Not Found', { status: 404 });
        },
        openSocketFn: (url, protocols, handlers) => {
          const parsed = new URL(url);
          const match = /\/api\/rooms\/([^/]+)\/ws$/.exec(parsed.pathname);
          const roomId = match?.[1] ?? 'r1';
          const pair = createInMemoryPeerPair();
          let lastDownDeliverMs = clock.now();
          let closed = false;
          const wrappedHandlers = {
            onOpen: () => {
              handlers.onOpen();
            },
            onClose: (code: number, reason: string) => {
              closed = true;
              handlers.onClose(code, reason);
            },
            onError: (msg: string) => handlers.onError(msg),
            onMessage: (data: ArrayBuffer | Uint8Array | string) => {
              const copy =
                data instanceof Uint8Array
                  ? data.slice()
                  : data instanceof ArrayBuffer
                    ? data.slice(0)
                    : data;
              const now = clock.now();
              const delay = wsDelayMs.get(slotHint) ?? 0;
              const deliverAt = Math.max(now + delay, lastDownDeliverMs);
              lastDownDeliverMs = deliverAt;
              const waitMs = Math.max(0, deliverAt - now);
              if (waitMs <= 0) {
                handlers.onMessage(copy);
                return;
              }
              clock.scheduleTimeout(() => {
                if (!closed) {
                  handlers.onMessage(copy);
                }
              }, waitMs);
            },
          };
          const conn = pair.connectClient(wrappedHandlers);
          void server
            .withWsUpgrade(
              roomId,
              {
                protocolHeader: protocols.join(', '),
                originHeader: 'http://lab.local',
                expectedOrigin: 'http://lab.local',
                remoteIp: '127.0.0.1',
              },
              () => (closed ? null : pair.serverSocket),
            )
            .then((res) => {
              if (!res.accepted) {
                if (!closed) {
                  handlers.onError(res.error);
                  handlers.onClose(1008, res.error);
                }
                return;
              }
            });
          return {
            send: (payload) => conn.send(payload),
            close: (code, reason) => {
              conn.close(code, reason);
            },
          };
        },
        now: clock.now,
        scheduleTimeout: clock.scheduleTimeout,
        scheduleInterval: clock.scheduleInterval,
        p2p: {
          enabled: true,
          enableTickGossip: true,
          createPeerConnection: fabric.createFactoryForSlot(slotHint),
          ...(p2pOpts.resolveIceServers !== undefined
            ? { resolveIceServers: p2pOpts.resolveIceServers }
            : {}),
          ...(p2pOpts.connectTimeoutMs !== undefined
            ? { connectTimeoutMs: p2pOpts.connectTimeoutMs }
            : {}),
        },
        onError: (msg) => errors.push(msg),
      });
      bridge.attach(client);
      return { sim, host, client, errors };
    };

    // 1. Prove default 8 s NAT timeout fallback + failing resolveIceServers() STUN fallback
    fabric.blackholeNat = true;
    const nat1 = makePeer(1, {
      resolveIceServers: async () => {
        throw new Error('TURN token endpoint offline');
      },
    });
    const nat2 = makePeer(2, {
      resolveIceServers: async () => turnServers,
    });
    await nat1.client.connect('nat-room', { playerCount: 2, seed: 1337 });
    await nat2.client.connect('nat-room', { playerCount: 2, seed: 1337 });
    await flushAsync(20);

    // Slot 1 fell back to DEFAULT_RTC_STUN_SERVERS after resolver rejection; Slot 2 got custom TURN servers
    expect(fabric.observedIceServers.get(1)?.[0]).toEqual(DEFAULT_RTC_STUN_SERVERS);
    expect(fabric.observedIceServers.get(2)?.[0]).toEqual(turnServers);

    // Advance past DEFAULT_RTC_CONNECT_TIMEOUT_MS (8000 ms) while blackholed -> falls back to WS relay cleanly and closes stalled PeerConnections
    expect(DEFAULT_RTC_CONNECT_TIMEOUT_MS).toBe(8000);
    expect(fabric.getAllPcs().length).toBeGreaterThanOrEqual(2);
    expect(fabric.getAllPcs().every((pc) => !pc.closed)).toBe(true);
    clock.advanceBy(8200);
    await flushAsync();
    expect(fabric.getAllPcs().every((pc) => pc.closed)).toBe(true);
    expect(nat1.client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('relay');
    expect(nat2.client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('relay');
    // Authoritative WS ticks still advance cleanly despite NAT blackhole
    expect(nat1.client.getState().appliedTick).toBeGreaterThan(50);
    expect(nat2.client.getState().appliedTick).toBeGreaterThan(50);
    nat1.client.dispose();
    nat2.client.dispose();
    nat1.host.dispose();
    nat2.host.dispose();

    // 2. Prove live P2P establishment with resolveIceServers() TURN + p2pEnableTickGossip mismatch recovery
    fabric.blackholeNat = false;
    fabric.observedIceServers.clear();
    fabric.channelsBySlot.clear();
    const p1 = makePeer(1, { resolveIceServers: async () => turnServers });
    const p2 = makePeer(2, { resolveIceServers: async () => turnServers });

    await p1.client.connect('gossip-room', { playerCount: 2, seed: 1337 });
    await p2.client.connect('gossip-room', { playerCount: 2, seed: 1337 });
    await flushAsync();

    expect(p1.client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('p2p');
    expect(p2.client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('p2p');

    // Delay Slot 2's WS downstream by 150 ms so Slot 1's P2P tick gossip (0xd2) arrives FIRST,
    // and tamper with one outgoing P2P tickBundle (0xd2) from Slot 1 to simulate a malicious/corrupted gossip hash!
    wsDelayMs.set(2, 150);
    let tampered = false;
    const slot1Dc = fabric.channelsBySlot.get(1)?.[0];
    expect(slot1Dc).toBeDefined();
    if (slot1Dc !== undefined) {
      slot1Dc.onInterceptSend = (bytes) => {
        // RTC_P2P_TICK_BUNDLE opcode is 0xd2 (210)
        if (!tampered && bytes[0] === 0xd2) {
          tampered = true;
          const decoded = VERIFY_PROTOCOL.decodeRtcPeerFrame(bytes, { tickHz: 20 });
          if (decoded.type === 'tickBundle' && decoded.entries.length > 0) {
            const forgedEntries = decoded.entries.map((e, idx) =>
              idx === decoded.entries.length - 1
                ? {
                    tick: e.tick,
                    commands: [
                      { tick: e.tick, seq: 99, playerId: 1, kind: 1, delta: 77 },
                    ],
                  }
                : { tick: e.tick, commands: e.commands },
            );
            return VERIFY_PROTOCOL.encodeRtcTickBundleFrame(
              {
                branchId: decoded.branchId,
                senderSlot: decoded.senderSlot,
                entries: forgedEntries,
              },
              { tickHz: 20 },
            );
          }
        }
        return bytes;
      };
    }

    p1.client.sendCommands([{ tick: 0, seq: 1, playerId: 1, kind: 1, delta: 3 }]);
    for (let step = 0; step < 10; step += 1) {
      clock.advanceBy(50);
      await flushAsync(4);
    }

    expect(tampered).toBe(true);
    // Slot 2 MUST have detected the P2P tick gossip mismatch, disabled P2P, and re-hydrated canonical state!
    expect(
      p2.errors.some((msg) => msg.includes('P2P tick gossip mismatch')),
    ).toBe(true);
    expect(p2.client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('relay');

    // Remove WS delay, pause to drain both jitter buffers cleanly, and assert bit-exact StateDigest parity
    wsDelayMs.set(2, 0);
    for (let step = 0; step < 12; step += 1) {
      clock.advanceBy(50);
      await flushAsync(4);
    }
    p1.client.sendPause(true);
    for (let step = 0; step < 4; step += 1) {
      clock.advanceBy(50);
      await flushAsync(4);
    }
    const t1 = p1.client.getState().appliedTick;
    const t2 = p2.client.getState().appliedTick;
    expect(t1).toBeGreaterThan(10);
    expect(t2).toBe(t1);
    expect(digestsEqual(p1.sim.hash(), p2.sim.hash())).toBe(true);

    p1.client.dispose();
    p2.client.dispose();
    p1.host.dispose();
    p2.host.dispose();
    await server.close();
  });

  it('converges 2 rollback peers over lossy unordered P2P DataChannels when 0xd1 hints conflict with canonical WS', async () => {
    const clock = new VirtualClock();
    const fabric = new HarnessRtcFabric();
    const rng = new Prng(0x70327021);
    const serverTimers = new Map<number, () => void>();
    let nextServerTimerId = 1;
    const server = new NodeRoomServer<VerifyConfig, VerifyCmd>({
      adapter: {
        protocol: VERIFY_PROTOCOL,
        activeMatchStatus: 0,
        simVersion: '0.1.0',
        defaultTickHz: 20,
        createDefaultConfig: () => ({ tickHz: 20 }),
        createRoomConfig: () => ({ tickHz: 20 }),
        getPlayerCount: () => 2,
        configsEqual: (a, b) => a.tickHz === b.tickHz,
        stampIngressCommand: (cmd, tick, seq, slot) => ({
          tick,
          seq,
          playerId: slot,
          kind: cmd.kind,
          delta: cmd.delta,
        }),
        inspectSnapshotHeader: () => ({ seed: 2026, tick: 0, config: { tickHz: 20 } }),
        encodeReplayCommandStream: VERIFY_CMD_CODEC.encodeReplayCommandStream,
      },
      parseJoinRequest: parseBaseJoinRoomRequest,
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      nowMs: clock.now,
      setTimer: (cb, delayMs) => {
        const id = nextServerTimerId++;
        serverTimers.set(id, clock.scheduleTimeout(cb, delayMs));
        return id;
      },
      clearTimer: (handle) => {
        if (typeof handle === 'number') {
          const cancel = serverTimers.get(handle);
          if (cancel !== undefined) {
            serverTimers.delete(handle);
            cancel();
          }
        }
      },
    });

    const adapter = createLockstepClientAdapter({
      protocol: VERIFY_PROTOCOL,
      createDefaultConfig: () => ({ tickHz: 20 }),
    });

    const wsDelayMs = new Map<number, number>([
      [1, 10],
      [2, 130],
    ]);

    const makeRollbackPeer = (slotHint: number, syncMode: LockstepSyncMode = 'rollback') => {
      const sim = new CounterSim();
      const bridge = createLockstepHostBridge({ defaultMatchStatus: 0 });
      const cancels = new Map<number, () => void>();
      let nextSchedId = 1;
      const host = new DirectSimHost(sim, {
        tickHz: 20,
        rollback: { inputPredictor: new RepeatLastCommandPredictor<VerifyCmd>() },
        scheduler: {
          now: clock.now,
          setTimeout: (cb, ms) => {
            const id = nextSchedId++;
            cancels.set(id, clock.scheduleTimeout(cb, ms));
            return { id };
          },
          clearTimeout: (handle) => {
            const cancel = cancels.get(handle.id);
            if (cancel !== undefined) {
              cancels.delete(handle.id);
              cancel();
            }
          },
        },
        onFrame: (frame, tel) => bridge.onFrame(frame, tel),
        onConfirmedTick: (ev, tel) => bridge.onConfirmedTick(ev, tel),
      });
      const errors: string[] = [];
      const client = new LockstepClient(host, adapter, {
        baseOrigin: 'http://lab.local',
        syncMode,
        rollback: { maxRollbackFrames: 16, inputDelayTicks: 0 },
        autoInputDelay: false,
        clockPingIntervalMs: 300,
        fetchFn: async (input, init) => {
          const req = new Request(input, init);
          return (await server.handleApiFetch(req)) ?? new Response('Not Found', { status: 404 });
        },
        openSocketFn: (url, protocols, handlers) => {
          const parsed = new URL(url);
          const match = /\/api\/rooms\/([^/]+)\/ws$/.exec(parsed.pathname);
          const roomId = match?.[1] ?? 'rb-p2p';
          const pair = createInMemoryPeerPair();
          let lastDownDeliverMs = clock.now();
          let closed = false;
          const conn = pair.connectClient({
            onOpen: () => handlers.onOpen(),
            onClose: (code, reason) => {
              closed = true;
              handlers.onClose(code, reason);
            },
            onError: (msg) => handlers.onError(msg),
            onMessage: (data) => {
              const copy =
                data instanceof Uint8Array
                  ? data.slice()
                  : data instanceof ArrayBuffer
                    ? data.slice(0)
                    : data;
              const now = clock.now();
              const delay = wsDelayMs.get(slotHint) ?? 0;
              const deliverAt = Math.max(now + delay, lastDownDeliverMs);
              lastDownDeliverMs = deliverAt;
              const waitMs = Math.max(0, deliverAt - now);
              if (waitMs <= 0) {
                handlers.onMessage(copy);
                return;
              }
              clock.scheduleTimeout(() => {
                if (!closed) handlers.onMessage(copy);
              }, waitMs);
            },
          });
          void server
            .withWsUpgrade(
              roomId,
              {
                protocolHeader: protocols.join(', '),
                originHeader: 'http://lab.local',
                expectedOrigin: 'http://lab.local',
                remoteIp: '127.0.0.1',
              },
              () => (closed ? null : pair.serverSocket),
            )
            .then((res) => {
              if (!res.accepted) {
                if (!closed) {
                  handlers.onError(res.error);
                  handlers.onClose(1008, res.error);
                }
                return;
              }
            });
          return {
            send: (payload) => conn.send(payload),
            close: (code, reason) => {
              closed = true;
              conn.close(code, reason);
            },
          };
        },
        now: clock.now,
        scheduleTimeout: clock.scheduleTimeout,
        scheduleInterval: clock.scheduleInterval,
        p2p: {
          enabled: true,
          enableTickGossip: false,
          redundancyK: 4,
          createPeerConnection: fabric.createFactoryForSlot(slotHint),
        },
        onError: (msg) => errors.push(msg),
      });
      bridge.attach(client);
      return { sim, host, bridge, client, errors };
    };

    const p1 = makeRollbackPeer(1);
    const p2 = makeRollbackPeer(2);
    try {
      await p1.client.connect('rb-p2p-conflict', { playerCount: 2, seed: 2026 });
      await p2.client.connect('rb-p2p-conflict', { playerCount: 2, seed: 2026 });
      for (let i = 0; i < 12; i += 1) {
        clock.advanceBy(50);
        await flushAsync(8);
      }

      expect(p1.host.getTelemetry()?.clockMode).toBe('rollback');
      expect(p2.host.getTelemetry()?.clockMode).toBe('rollback');
      expect(p1.client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('p2p');
      expect(p2.client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('p2p');

      // Configure lossy & unordered DataChannel delivery + inject 2 conflicting 0xd1 hints from Slot 1 -> Slot 2
      let p2pDropped = 0;
      let p2pDelivered = 0;
      let conflictingHintsInjected = 0;

      const slot1Dc = fabric.channelsBySlot.get(1)?.[0];
      const slot2Dc = fabric.channelsBySlot.get(2)?.[0];
      expect(slot1Dc).toBeDefined();
      expect(slot2Dc).toBeDefined();

      const attachLossyUnordered = (dc: HarnessDataChannel | undefined, tamperHints: boolean): void => {
        if (dc === undefined) return;
        if (tamperHints) {
          dc.onInterceptSend = (bytes) => {
            // RTC_P2P_INPUT_BUNDLE opcode is 0xd1 (209)
            if (bytes[0] === 0xd1 && conflictingHintsInjected < 2) {
              const decoded = VERIFY_PROTOCOL.decodeRtcPeerFrame(bytes, { tickHz: 20 });
              if (decoded.type === 'inputBundle' && decoded.entries.length > 0) {
                conflictingHintsInjected += 1;
                const tamperedEntries = decoded.entries.map((e, idx) =>
                  idx === decoded.entries.length - 1
                    ? {
                        tick: e.tick,
                        commands: [
                          { tick: e.tick, seq: 0, playerId: 1, kind: 1, delta: 50 },
                        ],
                      }
                    : { tick: e.tick, commands: e.commands },
                );
                return VERIFY_PROTOCOL.encodeRtcInputBundleFrame(
                  {
                    branchId: decoded.branchId,
                    senderSlot: decoded.senderSlot,
                    entries: tamperedEntries,
                  },
                  { tickHz: 20 },
                );
              }
            }
            return bytes;
          };
        }
        dc.scheduleDeliver = (payload, deliver) => {
          // Never drop the injected conflicting hint frames so the conflict path is deterministically exercised
          const isInputHint = payload[0] === 0xd1;
          if ((!isInputHint || conflictingHintsInjected >= 2) && rng.nextInt(100) < 20) {
            p2pDropped += 1;
            return;
          }
          // Unordered jitter (5..45 ms, still faster than Slot 2's 130 ms WS delay!)
          const jitterDelay = 5 + rng.nextInt(41);
          clock.scheduleTimeout(() => {
            p2pDelivered += 1;
            deliver();
          }, jitterDelay);
        };
      };

      attachLossyUnordered(slot1Dc, true);
      attachLossyUnordered(slot2Dc, false);

      // Warm up CLOCK_PING & issue interleaved inputs from both peers
      for (let step = 0; step < 24; step += 1) {
        if (step % 2 === 0) {
          p1.client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: 1, delta: 7 + (step % 3) }]);
        }
        if (step % 3 === 0) {
          p2.client.sendCommands([{ tick: 0, seq: 0, playerId: 2, kind: 1, delta: -4 - (step % 2) }]);
        }
        clock.advanceBy(50);
        await flushAsync(4);
      }

      // Drop WS delay back to 0 (monotonic FIFO preserves order!), pause, and drain cleanly
      wsDelayMs.set(2, 0);
      p1.client.sendPause(true);
      for (let step = 0; step < 12; step += 1) {
        clock.advanceBy(50);
        await flushAsync(4);
      }

      expect(conflictingHintsInjected).toBeGreaterThanOrEqual(1);
      expect(p2pDropped).toBeGreaterThan(0);
      expect(p2pDelivered).toBeGreaterThan(0);
      expect(p1.errors).toEqual([]);
      expect(p2.errors).toEqual([]);

      const p2Metrics = p2.client.getRollbackNetMetrics();
      expect(p2Metrics).not.toBeNull();
      expect(p2Metrics!.rollbackCount).toBeGreaterThan(0);
      expect(p2Metrics!.mispredictionCount).toBeGreaterThan(0);
      expect(p2Metrics!.maxRollbackDepth).toBeGreaterThan(0);
      // Conflicting 0xd1 hints cause clean rollback reconciliation WITHOUT tearing down P2P
      expect(p2.client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('p2p');

      const t1 = p1.client.getState().appliedTick;
      const t2 = p2.client.getState().appliedTick;
      expect(t1).toBeGreaterThan(15);
      expect(t2).toBe(t1);
      expect(p1.host.getConfirmedTick()).toBe(t1);
      expect(p2.host.getConfirmedTick()).toBe(t2);
      expect(digestsEqual(p1.sim.hash(), p2.sim.hash())).toBe(true);
    } finally {
      p1.bridge.detach();
      p2.bridge.detach();
      p1.client.dispose();
      p2.client.dispose();
      p1.host.dispose();
      p2.host.dispose();
      await server.close();
    }
  });
});
