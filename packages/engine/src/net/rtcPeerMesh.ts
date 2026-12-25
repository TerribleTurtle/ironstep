import {
  DEFAULT_RTC_REDUNDANCY_K,
  MAX_RTC_SIGNAL_BYTES,
  RtcSlidingTickWindow,
  coerceBinaryPayload,
  hasSlotInMask,
  validateRtcRedundancyK,
} from '../protocol/index.ts';
import type {
  RtcFrameCodecs,
  RtcInputBundleEntry,
  RtcSignalKind,
  RtcTickBundleEntry,
  ServerRtcSignalPayload,
} from '../protocol/index.ts';
import { DEFAULT_BUDGET_P2P_MAX_PLAYERS } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkTransport,
} from '../sim/types.ts';
import {
  decodeIceCandidateSignal,
  decodeSdpSignal,
  defaultCreateRtcPeerConnection,
  encodeIceCandidateSignal,
  encodeSdpSignal,
} from './browserRtcAdapter.ts';
import type {
  CreateRtcPeerConnectionFn,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
} from './browserRtcAdapter.ts';

export { defaultCreateRtcPeerConnection };
export type {
  CreateRtcPeerConnectionFn,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
};

export const DEFAULT_RTC_MAX_PLAYERS = DEFAULT_BUDGET_P2P_MAX_PLAYERS;
export const DEFAULT_RTC_DATA_CHANNEL_LABEL = 'ironstep.p2p' as const;
export const DEFAULT_RTC_CONNECT_TIMEOUT_MS = 8000 as const;
export const DEFAULT_RTC_PING_INTERVAL_MS = 1000 as const;

const MAX_PENDING_ICE_CANDIDATES = 64 as const;
const MAX_P2P_SAMPLE_RTT_MS = 2000 as const;
const DEFAULT_RTC_ICE_RESOLVE_TIMEOUT_MS = 2000 as const;
const P2P_RTT_EMA_ALPHA = 0.2 as const;
const P2P_JITTER_EMA_ALPHA = 0.2 as const;

const EMPTY_BYTES = new Uint8Array(0);
const READY_ACK_BYTES = new Uint8Array([1]);

export const DEFAULT_RTC_STUN_SERVERS: readonly RtcIceServerConfig[] = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
]);

export interface RtcPeerMetrics {
  readonly slot: number;
  readonly transport: PeerLinkTransport;
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly lastActivityMs: number;
}

export interface RtcPeerMeshOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  readonly localSlot: number;
  readonly branchId: number;
  readonly maxPlayers?: number | undefined;
  readonly redundancyK?: number | undefined;
  readonly iceServers?: readonly RtcIceServerConfig[] | undefined;
  readonly resolveIceServers?:
    | (() => Promise<readonly RtcIceServerConfig[]> | readonly RtcIceServerConfig[])
    | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly pingIntervalMs?: number | undefined;
  readonly dataChannelLabel?: string | undefined;
  readonly createPeerConnection?: CreateRtcPeerConnectionFn | undefined;
  readonly protocol: RtcFrameCodecs<TConfig, TCmd>;
  readonly getConfig: () => TConfig;
  readonly sendSignal: (
    toSlot: number,
    signalKind: RtcSignalKind,
    payload: Uint8Array,
  ) => void;
  readonly now?: (() => number) | undefined;
  readonly scheduleInterval?: ((cb: () => void, intervalMs: number) => () => void) | undefined;
  readonly scheduleTimeout?: ((cb: () => void, delayMs: number) => () => void) | undefined;
  readonly onPeerTransportChange?:
    | ((slot: number, transport: PeerLinkTransport) => void)
    | undefined;
  readonly onPeerMetricsUpdated?: ((metrics: RtcPeerMetrics) => void) | undefined;
  readonly onInputBundle?:
    | ((senderSlot: number, entries: readonly RtcInputBundleEntry<TCmd>[]) => void)
    | undefined;
  readonly onTickBundle?:
    | ((senderSlot: number, entries: readonly RtcTickBundleEntry<TCmd>[]) => void)
    | undefined;
  readonly onCustomFrame?:
    | ((senderSlot: number, customOpcode: number, payload: Uint8Array) => void)
    | undefined;
}

type PeerPhase = 'waiting_ready' | 'connecting' | 'open' | 'fallback';

interface PeerLinkEntry {
  readonly slot: number;
  generation: number;
  phase: PeerPhase;
  sentReady: boolean;
  remoteReady: boolean;
  remoteDescriptionSet: boolean;
  pc: RtcPeerConnectionLike | null;
  dc: RtcDataChannelLike | null;
  cancelConnectTimeout: (() => void) | null;
  cancelReadyProbe: (() => void) | null;
  awaitingReadyProbeAck: boolean;
  pendingReadyWhileConnecting: boolean;
  readonly pendingIceCandidates: RtcIceCandidateLike[];
  hasRttSample: boolean;
  rttMs: number;
  lastRawRttMs: number;
  jitterMs: number;
  lastActivityMs: number;
}

function clampP2pMaxPlayers(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_RTC_MAX_PLAYERS;
  }
  const truncated = Math.trunc(raw);
  if (truncated < 2) return 2;
  if (truncated > DEFAULT_RTC_MAX_PLAYERS) return DEFAULT_RTC_MAX_PLAYERS;
  return truncated;
}

/**
 * Self-contained `2–4P` WebRTC full-mesh transport over unordered DataChannels
 * (`{ ordered: false, maxRetransmits: 0 }`).
 *
 * Handles mutual opt-in `'ready'` handshakes, glare-free lower-slot initiation,
 * non-blocking Trickle ICE with pre-description candidate queueing, `K`-tick redundant
 * input & verified tick-tail gossip, P2P RTT/jitter probing, branch-safe window flushes,
 * and independent per-link WebSocket relay fallback.
 */
export class RtcPeerMesh<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  private readonly localSlot: number;
  private readonly maxPlayers: number;
  private readonly redundancyK: number;
  private readonly staticIceServers: readonly RtcIceServerConfig[];
  private readonly resolveIceServersFn:
    | (() => Promise<readonly RtcIceServerConfig[]> | readonly RtcIceServerConfig[])
    | undefined;
  private readonly connectTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly dataChannelLabel: string;
  private readonly createPeerConnectionFn: CreateRtcPeerConnectionFn;
  private readonly protocol: RtcFrameCodecs<TConfig, TCmd>;
  private readonly getConfig: () => TConfig;
  private readonly sendSignalFn: (
    toSlot: number,
    signalKind: RtcSignalKind,
    payload: Uint8Array,
  ) => void;
  private readonly nowFn: () => number;
  private readonly scheduleIntervalFn: (cb: () => void, intervalMs: number) => () => void;
  private readonly scheduleTimeoutFn: (cb: () => void, delayMs: number) => () => void;
  private readonly onPeerTransportChange:
    | ((slot: number, transport: PeerLinkTransport) => void)
    | undefined;
  private readonly onPeerMetricsUpdated:
    | ((metrics: RtcPeerMetrics) => void)
    | undefined;
  private readonly onInputBundle:
    | ((senderSlot: number, entries: readonly RtcInputBundleEntry<TCmd>[]) => void)
    | undefined;
  private readonly onTickBundle:
    | ((senderSlot: number, entries: readonly RtcTickBundleEntry<TCmd>[]) => void)
    | undefined;
  private readonly onCustomFrame:
    | ((senderSlot: number, customOpcode: number, payload: Uint8Array) => void)
    | undefined;

  private branchId: number;
  private disposed = false;
  private nextPingSeq = 1;
  private cancelPingInterval: (() => void) | null = null;
  private readonly peers = new Map<number, PeerLinkEntry>();
  private readonly localInputWindow: RtcSlidingTickWindow<readonly TCmd[]>;
  private readonly authoritativeTickWindow: RtcSlidingTickWindow<readonly TCmd[]>;

  public constructor(options: RtcPeerMeshOptions<TConfig, TCmd>) {
    if (!Number.isInteger(options.localSlot) || options.localSlot < 1) {
      throw new RangeError(`RtcPeerMesh requires localSlot >= 1, got ${options.localSlot}`);
    }
    this.localSlot = options.localSlot;
    this.branchId = options.branchId >>> 0;
    this.maxPlayers = clampP2pMaxPlayers(options.maxPlayers);
    this.redundancyK = validateRtcRedundancyK(
      options.redundancyK ?? DEFAULT_RTC_REDUNDANCY_K,
    );
    this.staticIceServers =
      options.iceServers !== undefined && options.iceServers.length > 0
        ? options.iceServers
        : DEFAULT_RTC_STUN_SERVERS;
    this.resolveIceServersFn = options.resolveIceServers;
    this.connectTimeoutMs = Math.max(
      500,
      Math.trunc(options.connectTimeoutMs ?? DEFAULT_RTC_CONNECT_TIMEOUT_MS),
    );
    this.pingIntervalMs = Math.max(
      200,
      Math.trunc(options.pingIntervalMs ?? DEFAULT_RTC_PING_INTERVAL_MS),
    );
    this.dataChannelLabel = options.dataChannelLabel ?? DEFAULT_RTC_DATA_CHANNEL_LABEL;
    this.createPeerConnectionFn =
      options.createPeerConnection ?? defaultCreateRtcPeerConnection;
    this.protocol = options.protocol;
    this.getConfig = options.getConfig;
    this.sendSignalFn = options.sendSignal;
    this.nowFn =
      options.now ??
      (() =>
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now());
    this.scheduleIntervalFn =
      options.scheduleInterval ??
      ((cb, intervalMs) => {
        const id = globalThis.setInterval(cb, intervalMs);
        return () => {
          globalThis.clearInterval(id);
        };
      });
    this.scheduleTimeoutFn =
      options.scheduleTimeout ??
      ((cb, delayMs) => {
        const id = globalThis.setTimeout(cb, delayMs);
        return () => {
          globalThis.clearTimeout(id);
        };
      });
    this.onPeerTransportChange = options.onPeerTransportChange;
    this.onPeerMetricsUpdated = options.onPeerMetricsUpdated;
    this.onInputBundle = options.onInputBundle;
    this.onTickBundle = options.onTickBundle;
    this.onCustomFrame = options.onCustomFrame;

    this.localInputWindow = new RtcSlidingTickWindow<readonly TCmd[]>(this.redundancyK);
    this.authoritativeTickWindow = new RtcSlidingTickWindow<readonly TCmd[]>(
      this.redundancyK,
    );
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getMaxPlayers(): number {
    return this.maxPlayers;
  }

  public getRedundancyK(): number {
    return this.redundancyK;
  }

  public getPeerTransport(slot: number): PeerLinkTransport {
    const entry = this.peers.get(slot);
    return entry !== undefined && entry.phase === 'open' ? 'p2p' : 'relay';
  }

  public getPeerMetrics(slot: number): RtcPeerMetrics | null {
    const entry = this.peers.get(slot);
    if (entry === undefined) {
      return null;
    }
    return {
      slot: entry.slot,
      transport: entry.phase === 'open' ? 'p2p' : 'relay',
      rttMs: entry.rttMs,
      jitterMs: entry.jitterMs,
      lastActivityMs: entry.lastActivityMs,
    };
  }

  public getOpenPeerSlots(): readonly number[] {
    const open: number[] = [];
    for (const entry of this.peers.values()) {
      if (entry.phase === 'open') {
        open.push(entry.slot);
      }
    }
    open.sort((a, b) => a - b);
    return open;
  }

  public hasAnyOpenPeer(): boolean {
    for (const entry of this.peers.values()) {
      if (entry.phase === 'open') {
        return true;
      }
    }
    return false;
  }

  public hasFullCoverage(remoteSlots: readonly number[]): boolean {
    if (this.disposed || remoteSlots.length === 0) {
      return false;
    }
    for (let i = 0; i < remoteSlots.length; i += 1) {
      const slot = remoteSlots[i];
      if (slot === undefined || this.getPeerTransport(slot) !== 'p2p') {
        return false;
      }
    }
    return true;
  }

  /**
   * Flush `K`-tick sliding windows on `remoteBranch` or `roomReset` without tearing down
   * healthy in-room `RTCPeerConnection`s.
   */
  public flushWindows(nextBranchId: number): void {
    this.branchId = nextBranchId >>> 0;
    this.localInputWindow.clear();
    this.authoritativeTickWindow.clear();
  }

  /**
   * Synchronize active peer entries against the room's connected slot bitmask.
   * Tears down links for disconnected slots and sends opt-in `'ready'` beacons to new peers.
   */
  public syncPeers(connectedMask: number): void {
    if (this.disposed) return;

    const activeRemoteSlots = new Set<number>();
    for (let slot = 1; slot <= this.maxPlayers; slot += 1) {
      if (slot !== this.localSlot && hasSlotInMask(connectedMask, slot)) {
        activeRemoteSlots.add(slot);
      }
    }

    // Tear down peers that left the connected roster
    for (const slot of Array.from(this.peers.keys())) {
      if (!activeRemoteSlots.has(slot)) {
        this.removePeer(slot, false);
      }
    }

    // Ensure every connected peer within 2..maxPlayers receives an opt-in 'ready' beacon
    for (const slot of activeRemoteSlots) {
      const entry = this.getOrCreatePeer(slot);
      if (!entry.sentReady) {
        entry.sentReady = true;
        this.emitSignalSafe(slot, 'ready', EMPTY_BYTES);
        if (entry.remoteReady && this.localSlot < slot && entry.phase === 'waiting_ready') {
          void this.beginOffer(entry);
        }
      }
    }
  }

  /** Handle an authenticated `WS_S2C_RTC_SIGNAL` routed by `LockstepRoomCore`. */
  public handleSignal(signal: ServerRtcSignalPayload): void {
    if (this.disposed) return;
    if ((signal.branchId >>> 0) !== this.branchId) {
      return;
    }
    const fromSlot = signal.fromSlot;
    if (
      !Number.isInteger(fromSlot) ||
      fromSlot < 1 ||
      fromSlot > this.maxPlayers ||
      fromSlot === this.localSlot
    ) {
      return;
    }

    switch (signal.signalKind) {
      case 'ready': {
        const existing = this.peers.get(fromSlot);
        if (existing !== undefined && existing.phase === 'open') {
          // Never tear down a healthy open DataChannel on an unsolicited or duplicate 'ready':
          // - Lower-slot 0-byte 'ready': echo a 1-byte ack so a reconnected lower slot can send a real 'offer'.
          // - Higher-slot 0-byte 'ready': probe DataChannel liveness so a reloaded higher slot recovers P2P
          //   when its old DataChannel is unresponsive, while healthy peers answer the ping and stay open.
          if (signal.payload.byteLength === 0) {
            if (fromSlot < this.localSlot) {
              this.emitSignalSafe(fromSlot, 'ready', READY_ACK_BYTES);
            } else {
              this.probeOpenPeerOnReady(existing);
            }
          }
          return;
        }
        if (
          existing !== undefined &&
          existing.phase === 'connecting' &&
          fromSlot > this.localSlot &&
          signal.payload.byteLength === 0
        ) {
          existing.pendingReadyWhileConnecting = true;
          return;
        }
        if (existing !== undefined && existing.phase === 'fallback') {
          // Allow a peer that re-announced readiness after fallback or re-enable to renegotiate cleanly.
          this.resetPeerResources(existing, 'waiting_ready');
          existing.sentReady = false;
          existing.remoteReady = false;
        }
        const entry = this.getOrCreatePeer(fromSlot);
        const wasRemoteReady = entry.remoteReady;
        entry.remoteReady = true;
        if (!entry.sentReady) {
          entry.sentReady = true;
          this.emitSignalSafe(fromSlot, 'ready', EMPTY_BYTES);
        } else if (!wasRemoteReady && signal.payload.byteLength === 0) {
          this.emitSignalSafe(fromSlot, 'ready', READY_ACK_BYTES);
        }
        if (this.localSlot < fromSlot && entry.phase === 'waiting_ready') {
          void this.beginOffer(entry);
        }
        return;
      }

      case 'offer': {
        // Glare-free invariant: only a lower slot may initiate offers to a higher slot.
        if (fromSlot > this.localSlot) {
          return;
        }
        const sdp = decodeSdpSignal(signal.payload);
        if (sdp === null) return;

        const entry = this.getOrCreatePeer(fromSlot);
        entry.remoteReady = true;
        if (!entry.sentReady) {
          entry.sentReady = true;
          this.emitSignalSafe(fromSlot, 'ready', EMPTY_BYTES);
        }
        void this.handleIncomingOffer(entry, sdp);
        return;
      }

      case 'answer': {
        // Glare-free invariant: only a higher slot answers a lower slot's offer.
        if (fromSlot < this.localSlot) {
          return;
        }
        const entry = this.peers.get(fromSlot);
        if (entry === undefined || entry.phase !== 'connecting' || entry.pc === null) {
          return;
        }
        const sdp = decodeSdpSignal(signal.payload);
        if (sdp === null) return;
        void this.handleIncomingAnswer(entry, sdp);
        return;
      }

      case 'ice': {
        const entry = this.peers.get(fromSlot);
        if (entry === undefined || entry.phase === 'fallback') {
          return;
        }
        const candidate = decodeIceCandidateSignal(signal.payload);
        if (candidate === null || candidate.candidate.length === 0) {
          return;
        }
        if (entry.pc !== null && entry.remoteDescriptionSet) {
          void this.addIceCandidateSafe(entry, entry.generation, candidate);
        } else if (entry.pendingIceCandidates.length < MAX_PENDING_ICE_CANDIDATES) {
          entry.pendingIceCandidates.push(candidate);
        }
        return;
      }

      case 'bye': {
        const entry = this.peers.get(fromSlot);
        if (entry === undefined) {
          return;
        }
        const wasOpen = entry.phase === 'open';
        this.resetPeerResources(entry, 'waiting_ready');
        entry.remoteReady = false;
        entry.sentReady = false;
        if (wasOpen) {
          this.onPeerTransportChange?.(fromSlot, 'relay');
        }
        this.syncPingLoop();
        return;
      }
    }
  }

  /**
   * Push local player commands for `tick` into the bounded `K`-tick sliding window
   * and broadcast a single redundant `RTC_P2P_INPUT_BUNDLE` (`0xd1`) to all open peers.
   */
  public recordAndBroadcastLocalInput(
    tick: number,
    commands: readonly TCmd[],
  ): number {
    if (this.disposed) return 0;
    const cleanTick = tick >>> 0;
    const existing = this.localInputWindow.get(cleanTick);
    const merged =
      existing !== undefined && existing.length > 0
        ? [...existing, ...commands]
        : commands;
    this.localInputWindow.push(cleanTick, merged);

    if (!this.hasAnyOpenPeer()) {
      return 0;
    }

    const entries: RtcInputBundleEntry<TCmd>[] = this.localInputWindow
      .entries()
      .map((item) => ({ tick: item.tick, commands: item.value }));
    if (entries.length === 0) {
      return 0;
    }

    let frame: Uint8Array;
    try {
      frame = this.protocol.encodeRtcInputBundleFrame(
        {
          branchId: this.branchId,
          senderSlot: this.localSlot,
          entries,
        },
        this.getConfig(),
      );
    } catch {
      return 0;
    }
    return this.broadcastRawFrame(frame);
  }

  /**
   * Push an authoritative server-confirmed tick into the bounded `K`-tick tail window
   * and gossip a verified `RTC_P2P_TICK_BUNDLE` (`0xd2`) to all open peers.
   */
  public recordAndGossipAuthoritativeTick(
    tick: number,
    commands: readonly TCmd[],
  ): number {
    if (this.disposed) return 0;
    const cleanTick = tick >>> 0;
    this.authoritativeTickWindow.push(cleanTick, commands);

    if (!this.hasAnyOpenPeer()) {
      return 0;
    }

    const entries = this.authoritativeTickWindow
      .entries()
      .map((item) => ({ tick: item.tick, commands: item.value }));
    if (entries.length === 0) {
      return 0;
    }

    let frame: Uint8Array;
    try {
      frame = this.protocol.encodeRtcTickBundleFrame(
        {
          branchId: this.branchId,
          senderSlot: this.localSlot,
          entries,
        },
        this.getConfig(),
      );
    } catch {
      return 0;
    }
    return this.broadcastRawFrame(frame);
  }

  /**
   * Send a game-defined `RTC_P2P_CUSTOM` (`0xd5`) frame to one open peer (`targetSlot`)
   * or broadcast to all open P2P peers when `targetSlot` is omitted.
   */
  public sendCustomFrame(
    customOpcode: number,
    payload: Uint8Array,
    targetSlot?: number,
  ): number {
    if (this.disposed || !this.hasAnyOpenPeer()) {
      return 0;
    }

    let frame: Uint8Array;
    try {
      frame = this.protocol.encodeRtcCustomFrame({
        branchId: this.branchId,
        senderSlot: this.localSlot,
        customOpcode,
        payload,
      });
    } catch {
      return 0;
    }

    if (targetSlot !== undefined) {
      const entry = this.peers.get(targetSlot);
      if (entry === undefined || entry.phase !== 'open') {
        return 0;
      }
      return this.sendRawToPeer(entry, frame) ? 1 : 0;
    }
    return this.broadcastRawFrame(frame);
  }

  /** Send `'bye'` beacons (when requested) and close all peer connections and timers. */
  public dispose(sendBye = true): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPingLoop();

    const entries = Array.from(this.peers.values());
    this.peers.clear();
    this.localInputWindow.clear();
    this.authoritativeTickWindow.clear();

    for (const entry of entries) {
      const hadActiveLink =
        entry.phase === 'open' || entry.phase === 'connecting' || entry.sentReady;
      if (sendBye && hadActiveLink) {
        try {
          this.sendSignalFn(entry.slot, 'bye', EMPTY_BYTES);
        } catch {
          // Signaling transport may close concurrently with teardown; ignore safely.
        }
      }
      this.resetPeerResources(entry, 'fallback');
    }
  }

  // --- Internal Handshake, Trickle ICE, Fallback & DataChannel Framing ---

  private getOrCreatePeer(slot: number): PeerLinkEntry {
    let entry = this.peers.get(slot);
    if (entry === undefined) {
      entry = {
        slot,
        generation: 0,
        phase: 'waiting_ready',
        sentReady: false,
        remoteReady: false,
        remoteDescriptionSet: false,
        pc: null,
        dc: null,
        cancelConnectTimeout: null,
        cancelReadyProbe: null,
        awaitingReadyProbeAck: false,
        pendingReadyWhileConnecting: false,
        pendingIceCandidates: [],
        hasRttSample: false,
        rttMs: 0,
        lastRawRttMs: 0,
        jitterMs: 0,
        lastActivityMs: 0,
      };
      this.peers.set(slot, entry);
    }
    return entry;
  }

  private removePeer(slot: number, sendBye: boolean): void {
    const entry = this.peers.get(slot);
    if (entry === undefined) return;
    const wasOpen = entry.phase === 'open';
    if (sendBye) {
      this.emitSignalSafe(slot, 'bye', EMPTY_BYTES);
    }
    this.resetPeerResources(entry, 'fallback');
    this.peers.delete(slot);
    if (wasOpen && !this.disposed) {
      this.onPeerTransportChange?.(slot, 'relay');
    }
    this.syncPingLoop();
  }

  private resetPeerResources(entry: PeerLinkEntry, nextPhase: PeerPhase): void {
    entry.generation += 1;
    entry.phase = nextPhase;
    entry.remoteDescriptionSet = false;
    entry.awaitingReadyProbeAck = false;
    entry.pendingReadyWhileConnecting = false;
    entry.pendingIceCandidates.length = 0;
    entry.hasRttSample = false;
    entry.rttMs = 0;
    entry.lastRawRttMs = 0;
    entry.jitterMs = 0;
    entry.lastActivityMs = 0;

    if (entry.cancelConnectTimeout !== null) {
      const cancel = entry.cancelConnectTimeout;
      entry.cancelConnectTimeout = null;
      cancel();
    }

    if (entry.cancelReadyProbe !== null) {
      const cancelProbe = entry.cancelReadyProbe;
      entry.cancelReadyProbe = null;
      cancelProbe();
    }

    if (entry.dc !== null) {
      const dc = entry.dc;
      entry.dc = null;
      dc.onopen = null;
      dc.onclose = null;
      dc.onerror = null;
      dc.onmessage = null;
      try {
        dc.close();
      } catch {
        // Ignore already-closed DataChannel teardown errors.
      }
    }

    if (entry.pc !== null) {
      const pc = entry.pc;
      entry.pc = null;
      pc.onicecandidate = null;
      pc.ondatachannel = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore already-closed PeerConnection teardown errors.
      }
    }
  }

  private fallbackPeerToRelay(entry: PeerLinkEntry, expectedGen: number): void {
    if (this.disposed || entry.generation !== expectedGen) {
      return;
    }
    const shouldRenegotiateHigherReady =
      this.localSlot < entry.slot &&
      (entry.awaitingReadyProbeAck || entry.pendingReadyWhileConnecting);
    const wasOpen = entry.phase === 'open';
    this.resetPeerResources(entry, 'fallback');
    if (wasOpen) {
      this.onPeerTransportChange?.(entry.slot, 'relay');
    }
    this.syncPingLoop();
    if (shouldRenegotiateHigherReady) {
      this.renegotiateAfterHigherSlotReady(entry);
    }
  }

  private probeOpenPeerOnReady(entry: PeerLinkEntry): void {
    if (
      this.disposed ||
      entry.phase !== 'open' ||
      entry.awaitingReadyProbeAck ||
      entry.cancelReadyProbe !== null
    ) {
      return;
    }
    const probeGen = entry.generation;
    entry.awaitingReadyProbeAck = true;
    const sent = this.sendPingToPeer(entry);
    if (!sent) {
      if (!this.disposed && entry.generation === probeGen) {
        this.renegotiateAfterHigherSlotReady(entry);
      }
      return;
    }
    if (!entry.awaitingReadyProbeAck) {
      return;
    }
    const baseProbeMs = Math.max(250, this.pingIntervalMs);
    const rttBoundMs = entry.hasRttSample
      ? Math.max(400, Math.ceil(entry.rttMs * 4))
      : baseProbeMs;
    const probeTimeoutMs = Math.min(
      MAX_P2P_SAMPLE_RTT_MS,
      Math.max(baseProbeMs, rttBoundMs),
    );
    entry.cancelReadyProbe = this.scheduleTimeoutFn(() => {
      entry.cancelReadyProbe = null;
      if (
        this.disposed ||
        entry.generation !== probeGen ||
        entry.phase !== 'open' ||
        !entry.awaitingReadyProbeAck
      ) {
        return;
      }
      this.renegotiateAfterHigherSlotReady(entry);
    }, probeTimeoutMs);
  }

  private renegotiateAfterHigherSlotReady(entry: PeerLinkEntry): void {
    if (this.disposed || this.localSlot >= entry.slot) {
      return;
    }
    const wasOpen = entry.phase === 'open';
    this.resetPeerResources(entry, 'waiting_ready');
    if (wasOpen) {
      this.onPeerTransportChange?.(entry.slot, 'relay');
      this.syncPingLoop();
    }
    entry.remoteReady = true;
    entry.sentReady = true;
    this.emitSignalSafe(entry.slot, 'ready', READY_ACK_BYTES);
    void this.beginOffer(entry);
  }

  private async resolveIceServersSafe(): Promise<readonly RtcIceServerConfig[]> {
    const resolveFn = this.resolveIceServersFn;
    if (resolveFn === undefined) {
      return this.staticIceServers;
    }
    const timeoutMs = Math.min(
      DEFAULT_RTC_ICE_RESOLVE_TIMEOUT_MS,
      Math.max(250, Math.floor(this.connectTimeoutMs / 2)),
    );
    const timerBox: { cancel: (() => void) | null } = { cancel: null };
    try {
      const resolved = await new Promise<readonly RtcIceServerConfig[] | null>(
        (resolve) => {
          let settled = false;
          timerBox.cancel = this.scheduleTimeoutFn(() => {
            if (settled) return;
            settled = true;
            timerBox.cancel = null;
            resolve(null);
          }, timeoutMs);
          Promise.resolve()
            .then(() => resolveFn())
            .then(
              (servers) => {
                if (settled) return;
                settled = true;
                resolve(servers);
              },
              () => {
                if (settled) return;
                settled = true;
                resolve(null);
              },
            );
        },
      );
      if (resolved !== null && resolved.length > 0) {
        return resolved;
      }
    } finally {
      if (timerBox.cancel !== null) {
        const cancel = timerBox.cancel;
        timerBox.cancel = null;
        cancel();
      }
    }
    return this.staticIceServers;
  }

  private createAndBindPeerConnection(
    entry: PeerLinkEntry,
    gen: number,
    iceServers: readonly RtcIceServerConfig[],
  ): RtcPeerConnectionLike | null {
    let pc: RtcPeerConnectionLike | null;
    try {
      pc = this.createPeerConnectionFn(iceServers);
    } catch {
      pc = null;
    }
    if (pc === null || this.disposed || entry.generation !== gen) {
      try {
        pc?.close();
      } catch {
        // Ignore close failure on superseded connection.
      }
      return null;
    }

    entry.pc = pc;
    entry.cancelConnectTimeout = this.scheduleTimeoutFn(() => {
      if (entry.generation === gen && entry.phase === 'connecting') {
        this.fallbackPeerToRelay(entry, gen);
      }
    }, this.connectTimeoutMs);

    // Non-blocking Trickle ICE: emit every candidate immediately without awaiting gathering complete.
    pc.onicecandidate = (event) => {
      if (this.disposed || entry.generation !== gen) return;
      const cand = event.candidate;
      if (cand === null || cand.candidate.length === 0) return;
      const bytes = encodeIceCandidateSignal(cand);
      if (bytes.byteLength <= MAX_RTC_SIGNAL_BYTES) {
        this.emitSignalSafe(entry.slot, 'ice', bytes);
      }
    };

    const handleConnectionState = (): void => {
      if (this.disposed || entry.generation !== gen) return;
      const connState = pc.connectionState;
      const iceState = pc.iceConnectionState;
      if (
        connState === 'failed' ||
        connState === 'closed' ||
        iceState === 'failed' ||
        iceState === 'closed'
      ) {
        this.fallbackPeerToRelay(entry, gen);
      }
    };

    pc.onconnectionstatechange = handleConnectionState;
    pc.oniceconnectionstatechange = handleConnectionState;
    return pc;
  }

  private bindDataChannel(
    entry: PeerLinkEntry,
    gen: number,
    dc: RtcDataChannelLike,
  ): void {
    entry.dc = dc;
    dc.binaryType = 'arraybuffer';

    const markOpen = (): void => {
      if (this.disposed || entry.generation !== gen) return;
      if (entry.cancelConnectTimeout !== null) {
        const cancel = entry.cancelConnectTimeout;
        entry.cancelConnectTimeout = null;
        cancel();
      }
      if (entry.phase !== 'open') {
        entry.phase = 'open';
        entry.lastActivityMs = this.nowFn();
        this.onPeerTransportChange?.(entry.slot, 'p2p');
        this.syncPingLoop();
        this.sendPingToPeer(entry);
      }
    };

    dc.onopen = markOpen;
    dc.onclose = () => {
      this.fallbackPeerToRelay(entry, gen);
    };
    dc.onerror = () => {
      this.fallbackPeerToRelay(entry, gen);
    };
    dc.onmessage = (event) => {
      if (this.disposed || entry.generation !== gen) return;
      this.handleDataChannelMessage(entry, event.data);
    };

    if (dc.readyState === 'open') {
      markOpen();
    }
  }

  private async beginOffer(entry: PeerLinkEntry): Promise<void> {
    const wasOpen = entry.phase === 'open';
    const preservedIce =
      entry.phase === 'waiting_ready' ? entry.pendingIceCandidates.slice() : [];
    this.resetPeerResources(entry, 'connecting');
    entry.pendingIceCandidates.push(...preservedIce);
    if (wasOpen) {
      this.onPeerTransportChange?.(entry.slot, 'relay');
      this.syncPingLoop();
    }
    const gen = entry.generation;

    const iceServers = await this.resolveIceServersSafe();
    if (this.disposed || entry.generation !== gen) return;

    const pc = this.createAndBindPeerConnection(entry, gen, iceServers);
    if (pc === null) {
      this.fallbackPeerToRelay(entry, gen);
      return;
    }

    try {
      const dc = pc.createDataChannel(this.dataChannelLabel, {
        ordered: false,
        maxRetransmits: 0,
      });
      this.bindDataChannel(entry, gen, dc);

      const offer = await pc.createOffer();
      if (this.disposed || entry.generation !== gen) return;

      await pc.setLocalDescription({ type: 'offer', sdp: offer.sdp });
      if (this.disposed || entry.generation !== gen) return;

      const sdpBytes = encodeSdpSignal(offer.sdp);
      if (sdpBytes.byteLength === 0 || sdpBytes.byteLength > MAX_RTC_SIGNAL_BYTES) {
        this.fallbackPeerToRelay(entry, gen);
        return;
      }
      this.emitSignalSafe(entry.slot, 'offer', sdpBytes);
    } catch {
      this.fallbackPeerToRelay(entry, gen);
    }
  }

  private async handleIncomingOffer(entry: PeerLinkEntry, sdp: string): Promise<void> {
    const wasOpen = entry.phase === 'open';
    const preservedIce =
      entry.phase === 'waiting_ready' ? entry.pendingIceCandidates.slice() : [];
    this.resetPeerResources(entry, 'connecting');
    entry.pendingIceCandidates.push(...preservedIce);
    if (wasOpen) {
      this.onPeerTransportChange?.(entry.slot, 'relay');
      this.syncPingLoop();
    }
    const gen = entry.generation;

    const iceServers = await this.resolveIceServersSafe();
    if (this.disposed || entry.generation !== gen) return;

    const pc = this.createAndBindPeerConnection(entry, gen, iceServers);
    if (pc === null) {
      this.fallbackPeerToRelay(entry, gen);
      return;
    }

    pc.ondatachannel = (event) => {
      if (this.disposed || entry.generation !== gen) return;
      this.bindDataChannel(entry, gen, event.channel);
    };

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      if (this.disposed || entry.generation !== gen) return;
      entry.remoteDescriptionSet = true;
      await this.flushPendingIceCandidates(entry, gen);
      if (this.disposed || entry.generation !== gen) return;

      const answer = await pc.createAnswer();
      if (this.disposed || entry.generation !== gen) return;

      await pc.setLocalDescription({ type: 'answer', sdp: answer.sdp });
      if (this.disposed || entry.generation !== gen) return;

      const sdpBytes = encodeSdpSignal(answer.sdp);
      if (sdpBytes.byteLength === 0 || sdpBytes.byteLength > MAX_RTC_SIGNAL_BYTES) {
        this.fallbackPeerToRelay(entry, gen);
        return;
      }
      this.emitSignalSafe(entry.slot, 'answer', sdpBytes);
    } catch {
      this.fallbackPeerToRelay(entry, gen);
    }
  }

  private async handleIncomingAnswer(entry: PeerLinkEntry, sdp: string): Promise<void> {
    const gen = entry.generation;
    const pc = entry.pc;
    if (pc === null) return;
    entry.pendingReadyWhileConnecting = false;

    try {
      await pc.setRemoteDescription({ type: 'answer', sdp });
      if (this.disposed || entry.generation !== gen) return;
      entry.remoteDescriptionSet = true;
      await this.flushPendingIceCandidates(entry, gen);
    } catch {
      this.fallbackPeerToRelay(entry, gen);
    }
  }

  private async flushPendingIceCandidates(
    entry: PeerLinkEntry,
    gen: number,
  ): Promise<void> {
    if (entry.pendingIceCandidates.length === 0) return;
    const queued = entry.pendingIceCandidates.splice(0, entry.pendingIceCandidates.length);
    for (let i = 0; i < queued.length; i += 1) {
      if (this.disposed || entry.generation !== gen) return;
      const cand = queued[i];
      if (cand !== undefined) {
        await this.addIceCandidateSafe(entry, gen, cand);
      }
    }
  }

  private async addIceCandidateSafe(
    entry: PeerLinkEntry,
    gen: number,
    candidate: RtcIceCandidateLike,
  ): Promise<void> {
    if (this.disposed || entry.generation !== gen || entry.pc === null) return;
    try {
      await entry.pc.addIceCandidate(candidate);
    } catch {
      // Ignore individual Trickle ICE candidate rejections without tearing down healthy candidates.
    }
  }

  private handleDataChannelMessage(entry: PeerLinkEntry, data: unknown): void {
    const bytes = coerceBinaryPayload(data);
    if (bytes === null) {
      return;
    }
    let frame;
    try {
      frame = this.protocol.decodeRtcPeerFrame(bytes, this.getConfig());
    } catch {
      return;
    }

    // Enforce authenticated DataChannel peer identity and active branch
    if (frame.senderSlot !== entry.slot || (frame.branchId >>> 0) !== this.branchId) {
      return;
    }
    entry.lastActivityMs = this.nowFn();
    entry.awaitingReadyProbeAck = false;
    if (entry.cancelReadyProbe !== null) {
      const cancelProbe = entry.cancelReadyProbe;
      entry.cancelReadyProbe = null;
      cancelProbe();
    }

    switch (frame.type) {
      case 'inputBundle':
        this.onInputBundle?.(entry.slot, frame.entries);
        return;

      case 'tickBundle':
        this.onTickBundle?.(entry.slot, frame.entries);
        return;

      case 'ping': {
        const pong = this.protocol.encodeRtcPongFrame({
          branchId: this.branchId,
          senderSlot: this.localSlot,
          seq: frame.seq,
          clientSendMs: frame.clientSendMs,
        });
        this.sendRawToPeer(entry, pong);
        return;
      }

      case 'pong': {
        const nowU32 = Math.trunc(this.nowFn()) >>> 0;
        const rawElapsed = (nowU32 - (frame.clientSendMs >>> 0)) >>> 0;
        const sampleRtt = Math.min(MAX_P2P_SAMPLE_RTT_MS, rawElapsed);
        if (!entry.hasRttSample) {
          entry.hasRttSample = true;
          entry.rttMs = sampleRtt;
          entry.lastRawRttMs = sampleRtt;
          entry.jitterMs = 0;
        } else {
          const delta = Math.abs(sampleRtt - entry.lastRawRttMs);
          entry.lastRawRttMs = sampleRtt;
          entry.rttMs =
            entry.rttMs * (1 - P2P_RTT_EMA_ALPHA) + sampleRtt * P2P_RTT_EMA_ALPHA;
          entry.jitterMs =
            entry.jitterMs * (1 - P2P_JITTER_EMA_ALPHA) + delta * P2P_JITTER_EMA_ALPHA;
        }
        this.onPeerMetricsUpdated?.({
          slot: entry.slot,
          transport: 'p2p',
          rttMs: entry.rttMs,
          jitterMs: entry.jitterMs,
          lastActivityMs: entry.lastActivityMs,
        });
        return;
      }

      case 'custom':
        this.onCustomFrame?.(entry.slot, frame.customOpcode, frame.payload);
        return;
    }
  }

  private broadcastRawFrame(bytes: Uint8Array): number {
    let sent = 0;
    for (const entry of this.peers.values()) {
      if (entry.phase === 'open' && this.sendRawToPeer(entry, bytes)) {
        sent += 1;
      }
    }
    return sent;
  }

  private sendRawToPeer(entry: PeerLinkEntry, bytes: Uint8Array): boolean {
    const dc = entry.dc;
    if (dc === null || dc.readyState !== 'open') {
      return false;
    }
    try {
      dc.send(bytes);
      return true;
    } catch {
      this.fallbackPeerToRelay(entry, entry.generation);
      return false;
    }
  }

  private syncPingLoop(): void {
    if (this.disposed || !this.hasAnyOpenPeer()) {
      this.stopPingLoop();
      return;
    }
    if (this.cancelPingInterval !== null) {
      return;
    }
    this.cancelPingInterval = this.scheduleIntervalFn(() => {
      if (this.disposed || !this.hasAnyOpenPeer()) {
        this.stopPingLoop();
        return;
      }
      for (const entry of this.peers.values()) {
        if (entry.phase === 'open') {
          this.sendPingToPeer(entry);
        }
      }
    }, this.pingIntervalMs);
  }

  private stopPingLoop(): void {
    if (this.cancelPingInterval !== null) {
      const cancel = this.cancelPingInterval;
      this.cancelPingInterval = null;
      cancel();
    }
  }

  private sendPingToPeer(entry: PeerLinkEntry): boolean {
    if (this.disposed || entry.phase !== 'open') return false;
    const seq = this.nextPingSeq;
    this.nextPingSeq = ((this.nextPingSeq + 1) >>> 0) || 1;
    const clientSendMs = Math.trunc(this.nowFn()) >>> 0;
    const frame = this.protocol.encodeRtcPingFrame({
      branchId: this.branchId,
      senderSlot: this.localSlot,
      seq,
      clientSendMs,
    });
    return this.sendRawToPeer(entry, frame);
  }

  private emitSignalSafe(
    toSlot: number,
    signalKind: RtcSignalKind,
    payload: Uint8Array,
  ): void {
    if (this.disposed) return;
    try {
      this.sendSignalFn(toSlot, signalKind, payload);
    } catch {
      // Signaling transport may close concurrently with teardown; ignore safely.
    }
  }
}
