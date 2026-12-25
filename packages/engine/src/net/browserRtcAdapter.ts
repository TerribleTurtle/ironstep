import { isPlainRecord } from './browserSocket.ts';

const SIGNAL_ENCODER = new TextEncoder();
const SIGNAL_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface RtcIceServerConfig {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface RtcSessionDescriptionLike {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
}

export interface RtcIceCandidateLike {
  readonly candidate: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
  readonly usernameFragment?: string | null;
}

export interface RtcDataChannelInitLike {
  readonly ordered: boolean;
  readonly maxRetransmits?: number;
}

export interface RtcDataChannelLike {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  send(data: Uint8Array): void;
  close(): void;
}

export interface RtcPeerConnectionLike {
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  onicecandidate:
    | ((event: { readonly candidate: RtcIceCandidateLike | null }) => void)
    | null;
  ondatachannel:
    | ((event: { readonly channel: RtcDataChannelLike }) => void)
    | null;
  onconnectionstatechange: (() => void) | null;
  oniceconnectionstatechange: (() => void) | null;
  createDataChannel(
    label: string,
    init?: RtcDataChannelInitLike,
  ): RtcDataChannelLike;
  createOffer(): Promise<RtcSessionDescriptionLike>;
  createAnswer(): Promise<RtcSessionDescriptionLike>;
  setLocalDescription(description: RtcSessionDescriptionLike): Promise<void>;
  setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void>;
  addIceCandidate(candidate: RtcIceCandidateLike): Promise<void>;
  close(): void;
}

export type CreateRtcPeerConnectionFn = (
  iceServers: readonly RtcIceServerConfig[],
) => RtcPeerConnectionLike | null;

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

interface NativeRtcDataChannel {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  send(data: ArrayBuffer): void;
  close(): void;
}

interface NativeRtcPeerConnection {
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  onicecandidate: ((event: { readonly candidate: unknown }) => void) | null;
  ondatachannel: ((event: { readonly channel: unknown }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  oniceconnectionstatechange: (() => void) | null;
  createDataChannel(label: string, init?: Record<string, unknown>): unknown;
  createOffer(): Promise<{ readonly sdp?: string }>;
  createAnswer(): Promise<{ readonly sdp?: string }>;
  setLocalDescription(description: {
    readonly type: 'offer' | 'answer';
    readonly sdp: string;
  }): Promise<void>;
  setRemoteDescription(description: {
    readonly type: 'offer' | 'answer';
    readonly sdp: string;
  }): Promise<void>;
  addIceCandidate(candidate: Record<string, unknown>): Promise<void>;
  close(): void;
}

function isNativeRtcDataChannel(value: unknown): value is NativeRtcDataChannel {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'send') === 'function' &&
    typeof Reflect.get(value, 'close') === 'function' &&
    typeof Reflect.get(value, 'label') === 'string'
  );
}

function isNativeRtcPeerConnection(
  value: unknown,
): value is NativeRtcPeerConnection {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'createDataChannel') === 'function' &&
    typeof Reflect.get(value, 'createOffer') === 'function' &&
    typeof Reflect.get(value, 'createAnswer') === 'function' &&
    typeof Reflect.get(value, 'setLocalDescription') === 'function' &&
    typeof Reflect.get(value, 'setRemoteDescription') === 'function' &&
    typeof Reflect.get(value, 'addIceCandidate') === 'function' &&
    typeof Reflect.get(value, 'close') === 'function'
  );
}

function readIceCandidateLike(raw: unknown): RtcIceCandidateLike | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const cand = Reflect.get(raw, 'candidate');
  if (typeof cand !== 'string') {
    return null;
  }
  const sdpMid = Reflect.get(raw, 'sdpMid');
  const sdpMLineIndex = Reflect.get(raw, 'sdpMLineIndex');
  const usernameFragment = Reflect.get(raw, 'usernameFragment');
  return {
    candidate: cand,
    ...(typeof sdpMid === 'string' || sdpMid === null ? { sdpMid } : {}),
    ...(typeof sdpMLineIndex === 'number' || sdpMLineIndex === null
      ? { sdpMLineIndex }
      : {}),
    ...(typeof usernameFragment === 'string' || usernameFragment === null
      ? { usernameFragment }
      : {}),
  };
}

function wrapBrowserDataChannel(raw: NativeRtcDataChannel): RtcDataChannelLike {
  raw.binaryType = 'arraybuffer';
  const adapter: RtcDataChannelLike = {
    get label() {
      return raw.label;
    },
    get readyState() {
      return raw.readyState;
    },
    get binaryType() {
      return raw.binaryType;
    },
    set binaryType(value: string) {
      if (value === 'arraybuffer' || value === 'blob') {
        raw.binaryType = value;
      }
    },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send(data: Uint8Array) {
      raw.send(toExactArrayBuffer(data));
    },
    close() {
      raw.onopen = null;
      raw.onclose = null;
      raw.onerror = null;
      raw.onmessage = null;
      adapter.onopen = null;
      adapter.onclose = null;
      adapter.onerror = null;
      adapter.onmessage = null;
      raw.close();
    },
  };

  raw.onopen = () => {
    adapter.onopen?.();
  };
  raw.onclose = () => {
    adapter.onclose?.();
  };
  raw.onerror = (event: unknown) => {
    adapter.onerror?.(event);
  };
  raw.onmessage = (event: { readonly data: unknown }) => {
    adapter.onmessage?.({ data: event.data });
  };
  return adapter;
}

/**
 * Default browser `RTCPeerConnection` factory returning `null` in headless environments
 * where `RTCPeerConnection` is absent so `RtcPeerMesh` falls back cleanly to WS relay.
 * Uses structural reflection so `/net` stays free of DOM-lib global type assumptions.
 */
export function defaultCreateRtcPeerConnection(
  iceServers: readonly RtcIceServerConfig[],
): RtcPeerConnectionLike | null {
  const ctor: unknown = Reflect.get(globalThis, 'RTCPeerConnection');
  if (typeof ctor !== 'function') {
    return null;
  }

  const normalizedServers = iceServers.map((server) => ({
    urls: typeof server.urls === 'string' ? server.urls : [...server.urls],
    ...(server.username !== undefined ? { username: server.username } : {}),
    ...(server.credential !== undefined
      ? { credential: server.credential }
      : {}),
  }));

  const rawUnknown: unknown = Reflect.construct(ctor, [
    { iceServers: normalizedServers },
  ]);
  if (!isNativeRtcPeerConnection(rawUnknown)) {
    return null;
  }
  const rawPc = rawUnknown;
  const adapter: RtcPeerConnectionLike = {
    get connectionState() {
      return rawPc.connectionState ?? 'new';
    },
    get iceConnectionState() {
      return rawPc.iceConnectionState ?? 'new';
    },
    onicecandidate: null,
    ondatachannel: null,
    onconnectionstatechange: null,
    oniceconnectionstatechange: null,
    createDataChannel(
      label: string,
      init?: RtcDataChannelInitLike,
    ): RtcDataChannelLike {
      const dcInit: Record<string, unknown> =
        init !== undefined
          ? {
              ordered: init.ordered,
              ...(init.maxRetransmits !== undefined
                ? { maxRetransmits: init.maxRetransmits }
                : {}),
            }
          : { ordered: false, maxRetransmits: 0 };
      const rawChannel = rawPc.createDataChannel(label, dcInit);
      if (!isNativeRtcDataChannel(rawChannel)) {
        throw new Error(
          'RTCPeerConnection.createDataChannel returned an invalid channel',
        );
      }
      return wrapBrowserDataChannel(rawChannel);
    },
    async createOffer(): Promise<RtcSessionDescriptionLike> {
      const offer = await rawPc.createOffer();
      return { type: 'offer', sdp: offer.sdp ?? '' };
    },
    async createAnswer(): Promise<RtcSessionDescriptionLike> {
      const answer = await rawPc.createAnswer();
      return { type: 'answer', sdp: answer.sdp ?? '' };
    },
    async setLocalDescription(
      description: RtcSessionDescriptionLike,
    ): Promise<void> {
      await rawPc.setLocalDescription({
        type: description.type,
        sdp: description.sdp,
      });
    },
    async setRemoteDescription(
      description: RtcSessionDescriptionLike,
    ): Promise<void> {
      await rawPc.setRemoteDescription({
        type: description.type,
        sdp: description.sdp,
      });
    },
    async addIceCandidate(candidate: RtcIceCandidateLike): Promise<void> {
      await rawPc.addIceCandidate({
        candidate: candidate.candidate,
        ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
        ...(candidate.sdpMLineIndex !== undefined
          ? { sdpMLineIndex: candidate.sdpMLineIndex }
          : {}),
        ...(candidate.usernameFragment !== undefined
          ? { usernameFragment: candidate.usernameFragment }
          : {}),
      });
    },
    close() {
      rawPc.onicecandidate = null;
      rawPc.ondatachannel = null;
      rawPc.onconnectionstatechange = null;
      rawPc.oniceconnectionstatechange = null;
      adapter.onicecandidate = null;
      adapter.ondatachannel = null;
      adapter.onconnectionstatechange = null;
      adapter.oniceconnectionstatechange = null;
      rawPc.close();
    },
  };

  rawPc.onicecandidate = (event: { readonly candidate: unknown }) => {
    const parsed = readIceCandidateLike(event.candidate);
    adapter.onicecandidate?.({ candidate: parsed });
  };
  rawPc.ondatachannel = (event: { readonly channel: unknown }) => {
    if (isNativeRtcDataChannel(event.channel)) {
      adapter.ondatachannel?.({
        channel: wrapBrowserDataChannel(event.channel),
      });
    }
  };
  rawPc.onconnectionstatechange = () => {
    adapter.onconnectionstatechange?.();
  };
  rawPc.oniceconnectionstatechange = () => {
    adapter.oniceconnectionstatechange?.();
  };

  return adapter;
}

export function encodeIceCandidateSignal(
  candidate: RtcIceCandidateLike,
): Uint8Array {
  const payload = JSON.stringify({
    candidate: candidate.candidate,
    ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
    ...(candidate.sdpMLineIndex !== undefined
      ? { sdpMLineIndex: candidate.sdpMLineIndex }
      : {}),
    ...(candidate.usernameFragment !== undefined
      ? { usernameFragment: candidate.usernameFragment }
      : {}),
  });
  return SIGNAL_ENCODER.encode(payload);
}

export function decodeIceCandidateSignal(
  bytes: Uint8Array,
): RtcIceCandidateLike | null {
  try {
    const parsed: unknown = JSON.parse(SIGNAL_DECODER.decode(bytes));
    if (!isPlainRecord(parsed) || typeof parsed['candidate'] !== 'string') {
      return null;
    }
    const sdpMidRaw = parsed['sdpMid'];
    const sdpMLineIndexRaw = parsed['sdpMLineIndex'];
    const usernameFragmentRaw = parsed['usernameFragment'];
    return {
      candidate: parsed['candidate'],
      ...(typeof sdpMidRaw === 'string' || sdpMidRaw === null
        ? { sdpMid: sdpMidRaw }
        : {}),
      ...(typeof sdpMLineIndexRaw === 'number' || sdpMLineIndexRaw === null
        ? { sdpMLineIndex: sdpMLineIndexRaw }
        : {}),
      ...(typeof usernameFragmentRaw === 'string' ||
      usernameFragmentRaw === null
        ? { usernameFragment: usernameFragmentRaw }
        : {}),
    };
  } catch {
    return null;
  }
}

export function encodeSdpSignal(sdp: string): Uint8Array {
  return SIGNAL_ENCODER.encode(sdp);
}

export function decodeSdpSignal(bytes: Uint8Array): string | null {
  try {
    const sdp = SIGNAL_DECODER.decode(bytes);
    return sdp.length > 0 ? sdp : null;
  } catch {
    return null;
  }
}
