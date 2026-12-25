import {
  DEFAULT_RTC_STUN_SERVERS,
  defaultCreateRtcPeerConnection,
  defaultOpenBrowserSocket,
} from '@terribleturtles/ironstep/net';
import type {
  CreateRtcPeerConnectionFn,
  OpenRoomSocketFn,
  RtcDataChannelLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
} from '@terribleturtles/ironstep/net';
import { FifoDelayQueue } from './game/net/fifoDelayQueue.ts';
import { LAB_PROTOCOL } from './game/net/protocol.ts';
import type { VirtualNetProfile } from './game/net/virtualRelay.ts';
import type {
  LabConfig,
} from './game/sim/labSim.ts';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_DOWN,
  INPUT_RIGHT,
  createLabInputCmd,
} from './game/sim/labSim.ts';

export type IceTestMode = 'stun' | 'turn' | 'reject' | 'blackhole';

export interface LiveRtcFactoryOptions {
  readonly profile: VirtualNetProfile;
  readonly iceTestMode: IceTestMode;
  readonly tamperGossipOnce: boolean;
  readonly getSessionConfig?: () => LabConfig;
  readonly onResolvedIceUrl: (url: string) => void;
}

/**
 * Decode a `0xd2` P2P tick-bundle frame using the active session `LabConfig` and
 * forge its latest tick entry so gossip-tamper recovery tests exercise the real codec.
 */
export function tamperTickBundleFrame(
  data: Uint8Array,
  config: LabConfig,
): Uint8Array | null {
  if (data[0] !== 0xd2) {
    return null;
  }
  try {
    const decoded = LAB_PROTOCOL.decodeRtcPeerFrame(data, config);
    if (decoded.type !== 'tickBundle' || decoded.entries.length === 0) {
      return null;
    }
    const targetSlot =
      decoded.senderSlot >= 1 && decoded.senderSlot <= config.playerCount
        ? decoded.senderSlot
        : 1;
    const forged = decoded.entries.map((entry, idx) =>
      idx === decoded.entries.length - 1
        ? {
            tick: entry.tick,
            commands: [
              createLabInputCmd(targetSlot, INPUT_RIGHT | INPUT_DOWN, entry.tick),
            ],
          }
        : { tick: entry.tick, commands: entry.commands },
    );
    return LAB_PROTOCOL.encodeRtcTickBundleFrame(
      {
        branchId: decoded.branchId,
        senderSlot: decoded.senderSlot,
        entries: forged,
      },
      config,
    );
  } catch {
    return null;
  }
}

/**
 * Wraps the live browser WebSocket with strict `FifoDelayQueue` RTT/jitter
 * impairment so TCP/WS ordering is preserved even under heavy jitter.
 */
export function createThrottledBrowserSocket(
  profile: VirtualNetProfile,
): OpenRoomSocketFn {
  return async (url, protocols, handlers) => {
    let closed = false;
    const upQueue = new FifoDelayQueue();
    const downQueue = new FifoDelayQueue();

    const sampleOneWay = (): number => {
      const baseOneWay = Math.max(0, profile.rttMs / 2);
      const jitter = Math.max(0, profile.jitterMs);
      return Math.max(
        0,
        Math.round(baseOneWay + (jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0)),
      );
    };

    const inner = await defaultOpenBrowserSocket(url, protocols, {
      onOpen: () => handlers.onOpen(),
      onClose: (code, reason) => {
        closed = true;
        upQueue.dispose();
        downQueue.dispose();
        handlers.onClose(code, reason);
      },
      onError: (msg) => handlers.onError(msg),
      onMessage: (data) => {
        downQueue.enqueue(sampleOneWay(), () => {
          if (!closed) handlers.onMessage(data);
        });
      },
    });
    return {
      send: (payload) => {
        if (closed) return;
        if (typeof payload === 'string') {
          inner.send(payload);
          return;
        }
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        upQueue.enqueue(sampleOneWay(), () => {
          if (!closed) inner.send(copy);
        });
      },
      close: (code, reason) => {
        closed = true;
        upQueue.dispose();
        downQueue.dispose();
        inner.close(code, reason);
      },
    };
  };
}

/**
 * Wraps browser `RTCPeerConnection` for live 2-tab verification:
 * records resolved ICE URLs, optionally blackholes ICE for 8 s NAT fallback tests,
 * optionally tampers 1 `0xd2` tick-gossip frame, and applies live RTT/jitter/loss impairment.
 */
export function createLiveRtcPeerConnectionFactory(
  options: LiveRtcFactoryOptions,
): CreateRtcPeerConnectionFn {
  let tampered = false;
  return (iceServers: readonly RtcIceServerConfig[]): RtcPeerConnectionLike | null => {
    for (let i = 0; i < iceServers.length; i += 1) {
      const srv = iceServers[i];
      if (srv === undefined) continue;
      const urls = typeof srv.urls === 'string' ? [srv.urls] : srv.urls;
      for (const u of urls) {
        options.onResolvedIceUrl(u);
      }
    }
    const base = defaultCreateRtcPeerConnection(iceServers);
    if (base === null) return null;
    if (options.iceTestMode === 'blackhole') {
      return {
        get connectionState() { return base.connectionState ?? 'new'; },
        get iceConnectionState() { return base.iceConnectionState ?? 'new'; },
        get onicecandidate() { return base.onicecandidate; },
        set onicecandidate(_fn) { base.onicecandidate = null; },
        get ondatachannel() { return base.ondatachannel; },
        set ondatachannel(fn) { base.ondatachannel = fn; },
        get onconnectionstatechange() { return base.onconnectionstatechange; },
        set onconnectionstatechange(fn) { base.onconnectionstatechange = fn; },
        get oniceconnectionstatechange() { return base.oniceconnectionstatechange; },
        set oniceconnectionstatechange(fn) { base.oniceconnectionstatechange = fn; },
        createDataChannel: (label, init) => base.createDataChannel(label, init),
        createOffer: () => base.createOffer(),
        createAnswer: () => base.createAnswer(),
        setLocalDescription: (desc) => base.setLocalDescription(desc),
        setRemoteDescription: (desc) => base.setRemoteDescription(desc),
        addIceCandidate: async () => {},
        close: () => base.close(),
      };
    }

    const channelCleanups: (() => void)[] = [];
    const wrapDataChannel = (dc: RtcDataChannelLike): RtcDataChannelLike => {
      const origSend = dc.send.bind(dc);
      const origClose = dc.close.bind(dc);
      const timers = new Set<number>();
      let closed = false;

      const clearTimers = (): void => {
        for (const id of timers) {
          window.clearTimeout(id);
        }
        timers.clear();
      };
      channelCleanups.push(() => {
        closed = true;
        clearTimers();
      });

      const sampleP2pDelayMs = (): number => {
        const baseOneWay = Math.max(0, (options.profile.rttMs * 0.6) / 2);
        const jitter = Math.max(0, options.profile.jitterMs * 0.6);
        const offset = jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0;
        return Math.max(0, Math.round(baseOneWay + offset));
      };

      const shouldDropP2p = (): boolean =>
        options.profile.lossPct > 0 && Math.random() * 100 < options.profile.lossPct;

      dc.send = (data: Uint8Array) => {
        if (closed) return;
        let outbound = data;
        if (options.tamperGossipOnce && !tampered && data[0] === 0xd2) {
          const activeConfig = options.getSessionConfig?.() ?? DEFAULT_LAB_CONFIG;
          const forged = tamperTickBundleFrame(data, activeConfig);
          if (forged !== null) {
            tampered = true;
            outbound = forged;
          }
        }
        if (shouldDropP2p()) {
          return;
        }
        const delayMs = sampleP2pDelayMs();
        if (delayMs <= 0) {
          origSend(outbound);
          return;
        }
        const copy = new Uint8Array(outbound.byteLength);
        copy.set(outbound);
        const id = window.setTimeout(() => {
          timers.delete(id);
          if (!closed && dc.readyState === 'open') {
            origSend(copy);
          }
        }, delayMs);
        timers.add(id);
      };

      dc.close = () => {
        closed = true;
        clearTimers();
        origClose();
      };

      return dc;
    };

    let userOnDataChannel: ((event: { readonly channel: RtcDataChannelLike }) => void) | null = null;
    return {
      get connectionState() { return base.connectionState ?? 'new'; },
      get iceConnectionState() { return base.iceConnectionState ?? 'new'; },
      get onicecandidate() { return base.onicecandidate; },
      set onicecandidate(fn) { base.onicecandidate = fn; },
      get ondatachannel() { return userOnDataChannel; },
      set ondatachannel(fn) {
        userOnDataChannel = fn;
        base.ondatachannel =
          fn === null
            ? null
            : (evt) => {
                fn({ channel: wrapDataChannel(evt.channel) });
              };
      },
      get onconnectionstatechange() { return base.onconnectionstatechange; },
      set onconnectionstatechange(fn) { base.onconnectionstatechange = fn; },
      get oniceconnectionstatechange() { return base.oniceconnectionstatechange; },
      set oniceconnectionstatechange(fn) { base.oniceconnectionstatechange = fn; },
      createDataChannel: (label, init) => wrapDataChannel(base.createDataChannel(label, init)),
      createOffer: () => base.createOffer(),
      createAnswer: () => base.createAnswer(),
      setLocalDescription: (desc) => base.setLocalDescription(desc),
      setRemoteDescription: (desc) => base.setRemoteDescription(desc),
      addIceCandidate: (cand) => base.addIceCandidate(cand),
      close: () => {
        for (const cleanup of channelCleanups) {
          cleanup();
        }
        channelCleanups.length = 0;
        base.close();
      },
    };
  };
}

export function buildIceResolver(
  iceTestMode: IceTestMode,
): (() => Promise<readonly RtcIceServerConfig[]>) | undefined {
  if (iceTestMode === 'turn') {
    return async () => [
      ...DEFAULT_RTC_STUN_SERVERS,
      {
        urls: 'turn:turn.ironstep.invalid:3478?transport=udp',
        username: 'lab-turn',
        credential: 'ephemeral-token',
      },
    ];
  }
  if (iceTestMode === 'reject') {
    return async () => {
      throw new Error('Simulated TURN credential endpoint failure');
    };
  }
  return undefined;
}
