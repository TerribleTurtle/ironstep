import {
  LOCKSTEP_MATCH_ACTIVE,
  bytesToHex,
} from '@terribleturtles/ironstep/protocol';
import type {
  RoomBugBundle,
  RoomDesyncRecord,
  RoomTickCommandRow,
} from '@terribleturtles/ironstep/protocol';
import type {
  CreateRtcPeerConnectionFn,
  OpenRoomSocketFn,
  RoomFetchFn,
  RoomSocketHandlers,
  RtcDataChannelLike,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from '@terribleturtles/ironstep/net';
import { digestsEqual } from '@terribleturtles/ironstep/sim';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  DEFAULT_LAB_CONFIG,
  LAB_CMD_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  encodeLabConfig,
} from '../sim/labSim.ts';
import type { LabCommand, LabConfig } from '../sim/labSim.ts';
import { FifoDelayQueue } from './fifoDelayQueue.ts';
import { LAB_PROTOCOL } from './protocol.ts';
import type { LabDigestSlot } from './protocol.ts';

export interface VirtualNetProfile {
  rttMs: number;
  jitterMs: number;
  lossPct: number;
}

export interface VirtualPacketEvent {
  readonly fromSlot: 1 | 2;
  readonly toSlot: 1 | 2;
  readonly transport: 'ws' | 'p2p';
  readonly kind: 'input' | 'tick' | 'heartbeat' | 'p2p';
  readonly bytes: number;
  readonly dropped: boolean;
  readonly durationMs: number;
}

const HEARTBEAT_RETENTION_TICKS = 120 as const;

interface PeerSlotConn {
  readonly slot: number;
  readonly token: string;
  readonly upQueue: FifoDelayQueue;
  readonly downQueue: FifoDelayQueue;
  handlers: RoomSocketHandlers | null;
  open: boolean;
}

class VirtualDataChannel implements RtcDataChannelLike {
  public readonly label: string;
  public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  public binaryType = 'arraybuffer';
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  public peer: VirtualDataChannel | null = null;
  private readonly relay: VirtualLabRelay;
  private readonly ownerSlot: 1 | 2;

  public constructor(label: string, relay: VirtualLabRelay, ownerSlot: 1 | 2) {
    this.label = label;
    this.relay = relay;
    this.ownerSlot = ownerSlot;
  }

  public markOpen(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  public send(data: Uint8Array): void {
    if (this.readyState !== 'open' || this.peer === null || this.peer.readyState !== 'open') {
      return;
    }
    const toSlot: 1 | 2 = this.ownerSlot === 1 ? 2 : 1;
    if (this.relay.shouldDropPacket()) {
      this.relay.emitPacketEvent({
        fromSlot: this.ownerSlot,
        toSlot,
        transport: 'p2p',
        kind: 'p2p',
        bytes: data.byteLength,
        dropped: true,
        durationMs: Math.max(90, this.relay.profile.rttMs * 0.45),
      });
      return;
    }
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const target = this.peer;
    // Unordered P2P DataChannel: ~60% of relay RTT with independent jitter and loss
    const delayMs = this.relay.scheduleUnordered(0.6, () => {
      if (target.readyState === 'open') {
        target.onmessage?.({ data: copy.buffer });
      }
    });
    this.relay.emitPacketEvent({
      fromSlot: this.ownerSlot,
      toSlot,
      transport: 'p2p',
      kind: 'p2p',
      bytes: data.byteLength,
      dropped: false,
      durationMs: Math.max(70, delayMs),
    });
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

class VirtualPeerConnection implements RtcPeerConnectionLike {
  public readonly id: number;
  public readonly ownerSlot: 1 | 2;
  public connectionState = 'new';
  public iceConnectionState = 'new';
  public onicecandidate: ((event: { readonly candidate: { readonly candidate: string } | null }) => void) | null = null;
  public ondatachannel: ((event: { readonly channel: RtcDataChannelLike }) => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  private dc: VirtualDataChannel | null = null;
  private readonly relay: VirtualLabRelay;

  public constructor(id: number, ownerSlot: 1 | 2, relay: VirtualLabRelay) {
    this.id = id;
    this.ownerSlot = ownerSlot;
    this.relay = relay;
  }

  public createDataChannel(label: string): RtcDataChannelLike {
    const dc = new VirtualDataChannel(label, this.relay, this.ownerSlot);
    this.dc = dc;
    return dc;
  }

  public async createOffer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'offer', sdp: `v-offer:${this.id}` };
  }

  public async createAnswer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'answer', sdp: `v-answer:${this.id}` };
  }

  public async setLocalDescription(_desc: RtcSessionDescriptionLike): Promise<void> {
    this.onicecandidate?.({ candidate: { candidate: `v-cand:${this.id}` } });
  }

  public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    if (desc.type === 'answer' && this.dc !== null) {
      const peerId = Number(desc.sdp.split(':')[1]);
      const remote = this.relay.getVirtualPc(peerId);
      if (remote !== undefined) {
        const remoteDc = new VirtualDataChannel(
          this.dc.label,
          this.relay,
          remote.ownerSlot,
        );
        remote.dc = remoteDc;
        this.dc.peer = remoteDc;
        remoteDc.peer = this.dc;
        remote.ondatachannel?.({ channel: remoteDc });
        this.connectionState = 'connected';
        this.iceConnectionState = 'connected';
        remote.connectionState = 'connected';
        remote.iceConnectionState = 'connected';
        this.dc.markOpen();
        remoteDc.markOpen();
      }
    }
  }

  public async addIceCandidate(): Promise<void> {
    // virtual link
  }

  public close(): void {
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    this.dc?.close();
  }
}

/**
 * Lightweight browser/Node binary relay & virtual P2P fabric for the in-page 2P Lab Sandbox.
 * Uses `FifoDelayQueue` to guarantee strict TCP/WebSocket ordering under heavy jitter,
 * unordered lossy delivery on virtual P2P DataChannels, heartbeat desync detection, and `/bug-bundle`.
 */
export class VirtualLabRelay {
  public readonly profile: VirtualNetProfile;
  private readonly seed: number;
  private readonly config: LabConfig;
  private readonly roomId: string;
  private readonly onPacketEvent: ((ev: VirtualPacketEvent) => void) | undefined;
  private readonly peers = new Map<number, PeerSlotConn>();
  private readonly tokenToSlot = new Map<string, number>();
  private readonly futureByTick = new Map<number, LabCommand[]>();
  private readonly tickRows: RoomTickCommandRow[] = [];
  private readonly allCommands: LabCommand[] = [];
  private readonly heartbeatsByTick = new Map<number, Map<number, StateDigest>>();
  private readonly pcs = new Map<number, VirtualPeerConnection>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  private nextPcId = 1;
  private nextSeq = 1;
  private currentTick = 0;
  private branchId = 0;
  private desync: RoomDesyncRecord<LabDigestSlot> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  public constructor(
    roomId: string,
    seed: number,
    profile: VirtualNetProfile,
    config: LabConfig = DEFAULT_LAB_CONFIG,
    onPacketEvent?: (ev: VirtualPacketEvent) => void,
  ) {
    this.roomId = roomId;
    this.seed = seed >>> 0;
    this.profile = profile;
    this.config = config;
    this.onPacketEvent = onPacketEvent;
  }

  public emitPacketEvent(ev: VirtualPacketEvent): void {
    this.onPacketEvent?.(ev);
  }

  public getVirtualPc(id: number): VirtualPeerConnection | undefined {
    return this.pcs.get(id);
  }

  public createPeerConnectionFactory(ownerSlot: 1 | 2): CreateRtcPeerConnectionFn {
    return () => {
      const id = this.nextPcId++;
      const pc = new VirtualPeerConnection(id, ownerSlot, this);
      this.pcs.set(id, pc);
      return pc;
    };
  }

  public shouldDropPacket(): boolean {
    const pct = this.profile.lossPct;
    return pct > 0 && Math.random() * 100 < pct;
  }

  private sampleOneWayMs(scale: number): number {
    const baseOneWay = Math.max(0, (this.profile.rttMs * scale) / 2);
    const jitter = Math.max(0, this.profile.jitterMs * scale);
    const offset = jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0;
    return Math.max(0, Math.round(baseOneWay + offset));
  }

  public scheduleUnordered(scale: number, fn: () => void): number {
    if (this.disposed) return 0;
    const delayMs = this.sampleOneWayMs(scale);
    if (delayMs === 0) {
      queueMicrotask(() => {
        if (!this.disposed) fn();
      });
      return 0;
    }
    const id = globalThis.setTimeout(() => {
      this.timers.delete(id);
      if (!this.disposed) fn();
    }, delayMs);
    this.timers.add(id);
    return delayMs;
  }

  /** Strict FIFO delivery preserving TCP/WebSocket ordering under heavy jitter. */
  private scheduleFifoWs(
    peer: PeerSlotConn,
    direction: 'up' | 'down',
    delayed: boolean,
    fn: () => void,
  ): number {
    if (this.disposed) return 0;
    const queue = direction === 'up' ? peer.upQueue : peer.downQueue;
    const delayMs = delayed ? this.sampleOneWayMs(1) : 0;
    return queue.enqueue(delayMs, () => {
      if (!this.disposed) fn();
    });
  }

  public readonly fetchFn: RoomFetchFn = async (input: string) => {
    const url = new URL(input, 'http://virtual.lab');
    if (url.pathname.endsWith('/join')) {
      const slot = this.peers.size + 1;
      const token = `${slot.toString(16).padStart(2, '0')}${'ab'.repeat(15)}`;
      const entry: PeerSlotConn = {
        slot,
        token,
        upQueue: new FifoDelayQueue(),
        downQueue: new FifoDelayQueue(),
        handlers: null,
        open: false,
      };
      this.peers.set(slot, entry);
      this.tokenToSlot.set(token, slot);
      return Response.json({
        roomId: this.roomId,
        slot,
        role: slot === 1 ? 'host' : 'guest',
        playerUid: `lab-p${slot}`,
        sessionToken: token,
        simVersion: LAB_SIM_VERSION,
        seed: this.seed,
        configHex: bytesToHex(encodeLabConfig(this.config)),
        branchId: this.branchId,
        currentTick: this.currentTick,
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
      });
    }

    if (url.pathname.endsWith('/catchup')) {
      const bundle = LAB_PROTOCOL.encodeCatchupBundle({
        simVersion: LAB_SIM_VERSION,
        seed: this.seed,
        config: this.config,
        branchId: this.branchId,
        currentTick: this.currentTick,
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        snapshot: null,
        tickCommands: this.tickRows.slice(),
        safeSpots: [],
      });
      return new Response(new Uint8Array(bundle), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    }

    if (url.pathname.endsWith('/bug-bundle')) {
      const bundle: RoomBugBundle<LabDigestSlot> = {
        roomId: this.roomId,
        simVersion: LAB_SIM_VERSION,
        seed: this.seed,
        configHex: bytesToHex(encodeLabConfig(this.config)),
        branchId: this.branchId,
        currentTick: this.currentTick,
        replayStreamHex: bytesToHex(
          LAB_CMD_CODEC.encodeReplayCommandStream(this.allCommands, this.config),
        ),
        desync: this.desync,
        safeSpots: [],
      };
      return Response.json(bundle);
    }

    return new Response('Not Found', { status: 404 });
  };

  public readonly openSocketFn: OpenRoomSocketFn = (_url, protocols, handlers) => {
    const tokenProto = protocols.find((p) => p.startsWith('token.'));
    const token = tokenProto !== undefined ? tokenProto.slice('token.'.length) : '';
    const slot = this.tokenToSlot.get(token) ?? 1;
    const peer = this.peers.get(slot);
    if (peer !== undefined) {
      peer.handlers = handlers;
      peer.open = true;
      peer.upQueue.clear();
      peer.downQueue.clear();
    }

    const mask = this.getConnectedMask();
    queueMicrotask(() => {
      if (this.disposed || peer === undefined || !peer.open) return;
      handlers.onOpen();
      handlers.onMessage(
        LAB_PROTOCOL.encodeServerWelcomeFrame({
          slot,
          role: slot === 1 ? 'host' : 'guest',
          seed: this.seed,
          config: this.config,
          branchId: this.branchId,
          currentTick: this.currentTick,
          paused: false,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          connectedMask: mask,
          uploaderSlot: 1,
        }),
      );
      this.broadcastRaw(
        LAB_PROTOCOL.encodeServerPeerRosterFrame({
          branchId: this.branchId,
          connectedMask: this.getConnectedMask(),
          playerCount: this.config.playerCount,
          currentTick: this.currentTick,
          uploaderSlot: 1,
        }),
        false,
      );
      this.ensureMetronome();
    });

    return {
      send: (payload) => {
        if (this.disposed || peer === undefined || !peer.open || typeof payload === 'string') {
          return;
        }
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        const effDelay = this.scheduleFifoWs(peer, 'up', true, () => {
          if (peer.open) this.handleClientFrame(slot, copy);
        });
        // Emit honest telemetry packet events: input changes (0x01) and sync-check heartbeats (0x02)
        if (slot === 1 || slot === 2) {
          if (copy[0] === 0x01) {
            this.emitPacketEvent({
              fromSlot: slot,
              toSlot: slot === 1 ? 2 : 1,
              transport: 'ws',
              kind: 'input',
              bytes: copy.byteLength,
              dropped: false,
              durationMs: Math.max(100, effDelay * 2),
            });
          } else if (copy[0] === 0x02) {
            this.emitPacketEvent({
              fromSlot: slot,
              toSlot: slot === 1 ? 2 : 1,
              transport: 'ws',
              kind: 'heartbeat',
              bytes: copy.byteLength,
              dropped: false,
              durationMs: Math.max(110, effDelay * 2),
            });
          }
        }
      },
      close: () => {
        if (peer !== undefined) {
          peer.open = false;
          peer.handlers = null;
          peer.upQueue.clear();
          peer.downQueue.clear();
        }
      },
    };
  };

  public dispose(): void {
    this.disposed = true;
    if (this.tickTimer !== null) {
      globalThis.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const id of this.timers) {
      globalThis.clearTimeout(id);
    }
    this.timers.clear();
    for (const peer of this.peers.values()) {
      peer.open = false;
      peer.handlers = null;
      peer.upQueue.dispose();
      peer.downQueue.dispose();
    }
    for (const pc of this.pcs.values()) {
      pc.close();
    }
    this.pcs.clear();
  }

  private getConnectedMask(): number {
    let mask = 0;
    for (const peer of this.peers.values()) {
      if (peer.open) mask |= 1 << (peer.slot - 1);
    }
    return mask;
  }

  private ensureMetronome(): void {
    if (this.tickTimer !== null || this.disposed) return;
    const periodMs = Math.round(1000 / LAB_TICK_HZ);
    this.tickTimer = globalThis.setInterval(() => {
      if (this.disposed) return;
      const nextTick = this.currentTick + 1;
      this.currentTick = nextTick;
      const rawCmds = this.futureByTick.get(nextTick) ?? [];
      this.futureByTick.delete(nextTick);
      const stamped: LabCommand[] = rawCmds.map((c) => ({
        tick: nextTick,
        seq: this.nextSeq++,
        playerId: c.playerId,
        kind: c.kind,
        mask: c.mask,
      }));
      if (stamped.length > 0) {
        this.allCommands.push(...stamped);
      }
      const { frame, commandsBlob } = LAB_PROTOCOL.encodeServerTickFrame(
        this.branchId,
        nextTick,
        stamped,
        this.config,
      );
      if (commandsBlob.byteLength > 0) {
        this.tickRows.push({ tick: nextTick, commandsBlob });
      }
      this.broadcastRaw(frame, true);
      // Report total room 30 Hz server tick downlink traffic (visualized subtly without spamming input bursts)
      this.emitPacketEvent({
        fromSlot: nextTick % 2 === 0 ? 1 : 2,
        toSlot: nextTick % 2 === 0 ? 2 : 1,
        transport: 'ws',
        kind: 'tick',
        bytes: frame.byteLength * Math.max(1, this.peers.size),
        dropped: false,
        durationMs: Math.max(90, this.profile.rttMs),
      });
    }, periodMs);
  }

  private handleClientFrame(fromSlot: number, bytes: Uint8Array): void {
    const decoded = LAB_PROTOCOL.decodeClientWsFrame(bytes, this.config);
    switch (decoded.type) {
      case 'commands': {
        const minTick = this.currentTick + 1;
        const maxTick = this.currentTick + 8;
        const desired = decoded.packet.tick;
        const targetTick =
          desired >= minTick && desired <= maxTick ? desired : minTick;
        let bucket = this.futureByTick.get(targetTick);
        if (bucket === undefined) {
          bucket = [];
          this.futureByTick.set(targetTick, bucket);
        }
        for (let i = 0; i < decoded.packet.commands.length; i += 1) {
          const cmd = decoded.packet.commands[i];
          if (cmd !== undefined) {
            bucket.push({ ...cmd, playerId: fromSlot });
          }
        }
        return;
      }

      case 'clockPing': {
        const pong = LAB_PROTOCOL.encodeServerClockPongFrame({
          branchId: this.branchId,
          seq: decoded.seq,
          clientSendMs: decoded.clientSendMs,
          serverTick: this.currentTick,
        });
        this.sendToSlot(fromSlot, pong, true);
        return;
      }

      case 'heartbeat': {
        let tickMap = this.heartbeatsByTick.get(decoded.tick);
        if (tickMap === undefined) {
          tickMap = new Map<number, StateDigest>();
          this.heartbeatsByTick.set(decoded.tick, tickMap);
        }
        tickMap.set(fromSlot, decoded.hashes);
        const pruneBefore = this.currentTick - HEARTBEAT_RETENTION_TICKS;
        if (pruneBefore > 0 && this.heartbeatsByTick.size > 16) {
          for (const t of this.heartbeatsByTick.keys()) {
            if (t < pruneBefore) this.heartbeatsByTick.delete(t);
          }
        }
        if (this.desync === null && tickMap.size >= 2) {
          const entries = Array.from(tickMap.entries()).sort((a, b) => a[0] - b[0]);
          const first = entries[0];
          const second = entries[1];
          if (first !== undefined && second !== undefined && !digestsEqual(first[1], second[1])) {
            const div = LAB_PROTOCOL.findFirstDivergingSubsystem(first[1], second[1]);
            const subsystem: LabDigestSlot | 'root' = div?.name ?? 'root';
            this.desync = {
              branchId: this.branchId,
              tick: decoded.tick,
              slotA: first[0],
              slotB: second[0],
              subsystem,
              hashesA: first[1],
              hashesB: second[1],
            };
            this.broadcastRaw(
              LAB_PROTOCOL.encodeServerDesyncAlertFrame({
                branchId: this.branchId,
                tick: decoded.tick,
                slotA: first[0],
                slotB: second[0],
                subsystem,
                hashA: div?.hashA ?? first[1].root,
                hashB: div?.hashB ?? second[1].root,
              }),
              false,
            );
          }
        }
        return;
      }

      case 'rtcSignal': {
        const relayFrame = LAB_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: this.branchId,
          fromSlot,
          signalKind: decoded.signalKind,
          payload: decoded.payload,
        });
        this.sendToSlot(decoded.toSlot, relayFrame, false);
        return;
      }

      default:
        return;
    }
  }

  private sendToSlot(slot: number, frame: Uint8Array, delayed: boolean): void {
    const peer = this.peers.get(slot);
    if (peer === undefined || !peer.open || peer.handlers === null) return;
    const copy = new Uint8Array(frame.byteLength);
    copy.set(frame);
    this.scheduleFifoWs(peer, 'down', delayed, () => {
      if (peer.open && peer.handlers !== null) {
        peer.handlers.onMessage(copy);
      }
    });
  }

  private broadcastRaw(frame: Uint8Array, delayed: boolean): void {
    for (const slot of this.peers.keys()) {
      this.sendToSlot(slot, frame, delayed);
    }
  }
}
