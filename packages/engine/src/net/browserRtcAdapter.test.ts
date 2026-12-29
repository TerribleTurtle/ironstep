import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeIceCandidateSignal,
  decodeSdpSignal,
  defaultCreateRtcPeerConnection,
  encodeIceCandidateSignal,
  encodeSdpSignal,
} from './browserRtcAdapter.ts';

class FakeNativeDataChannel {
  public readonly label: string;
  public readonly init: unknown;
  public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  public binaryType = 'blob';
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  public readonly sentBuffers: ArrayBuffer[] = [];
  public closeCalls = 0;

  public constructor(label: string, init?: unknown) {
    this.label = label;
    this.init = init;
  }

  public send(data: ArrayBuffer): void {
    this.sentBuffers.push(data);
  }

  public close(): void {
    this.closeCalls += 1;
    this.readyState = 'closed';
  }
}

class FakeNativePeerConnection {
  public static instances: FakeNativePeerConnection[] = [];
  public static nextCreateDataChannelResult: unknown = undefined;
  public static nextOfferResult: { readonly sdp?: string } = { sdp: 'v=0\r\no=offer' };
  public static nextAnswerResult: { readonly sdp?: string } = { sdp: 'v=0\r\no=answer' };

  public readonly config: unknown;
  public connectionState: string | undefined = 'connecting';
  public iceConnectionState: string | undefined = 'checking';
  public onicecandidate: ((event: { readonly candidate: unknown }) => void) | null = null;
  public ondatachannel: ((event: { readonly channel: unknown }) => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public readonly createdChannels: FakeNativeDataChannel[] = [];
  public localDescriptions: { readonly type: 'offer' | 'answer'; readonly sdp: string }[] = [];
  public remoteDescriptions: { readonly type: 'offer' | 'answer'; readonly sdp: string }[] = [];
  public addedCandidates: Record<string, unknown>[] = [];
  public closeCalls = 0;

  public constructor(config?: unknown) {
    this.config = config;
    FakeNativePeerConnection.instances.push(this);
  }

  public createDataChannel(label: string, init?: Record<string, unknown>): unknown {
    if (FakeNativePeerConnection.nextCreateDataChannelResult !== undefined) {
      const override = FakeNativePeerConnection.nextCreateDataChannelResult;
      FakeNativePeerConnection.nextCreateDataChannelResult = undefined;
      return override;
    }
    const dc = new FakeNativeDataChannel(label, init);
    this.createdChannels.push(dc);
    return dc;
  }

  public async createOffer(): Promise<{ readonly sdp?: string }> {
    return FakeNativePeerConnection.nextOfferResult;
  }

  public async createAnswer(): Promise<{ readonly sdp?: string }> {
    return FakeNativePeerConnection.nextAnswerResult;
  }

  public async setLocalDescription(desc: {
    readonly type: 'offer' | 'answer';
    readonly sdp: string;
  }): Promise<void> {
    this.localDescriptions.push(desc);
  }

  public async setRemoteDescription(desc: {
    readonly type: 'offer' | 'answer';
    readonly sdp: string;
  }): Promise<void> {
    this.remoteDescriptions.push(desc);
  }

  public async addIceCandidate(candidate: Record<string, unknown>): Promise<void> {
    this.addedCandidates.push(candidate);
  }

  public close(): void {
    this.closeCalls += 1;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  }
}

const ORIG_RTC_DESC = Object.getOwnPropertyDescriptor(
  globalThis,
  'RTCPeerConnection',
);

function setGlobalRtcPeerConnection(value: unknown): void {
  Object.defineProperty(globalThis, 'RTCPeerConnection', {
    value,
    configurable: true,
    writable: true,
  });
}

function restoreGlobalRtcPeerConnection(): void {
  if (ORIG_RTC_DESC !== undefined) {
    Object.defineProperty(globalThis, 'RTCPeerConnection', ORIG_RTC_DESC);
  } else {
    Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
  }
}

describe('browserRtcAdapter', () => {
  afterEach(() => {
    restoreGlobalRtcPeerConnection();
    FakeNativePeerConnection.instances = [];
    FakeNativePeerConnection.nextCreateDataChannelResult = undefined;
    FakeNativePeerConnection.nextOfferResult = { sdp: 'v=0\r\no=offer' };
    FakeNativePeerConnection.nextAnswerResult = { sdp: 'v=0\r\no=answer' };
  });

  it('fails closed (returns null) when RTCPeerConnection is missing, non-function, or constructs an invalid object', () => {
    Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
    expect(
      defaultCreateRtcPeerConnection([{ urls: 'stun:stun.l.google.com:19302' }]),
    ).toBeNull();

    setGlobalRtcPeerConnection({ notAFunction: true });
    expect(
      defaultCreateRtcPeerConnection([{ urls: 'stun:stun.l.google.com:19302' }]),
    ).toBeNull();

    class IncompletePc {
      public close(): void {}
    }
    setGlobalRtcPeerConnection(IncompletePc);
    expect(
      defaultCreateRtcPeerConnection([{ urls: 'stun:stun.l.google.com:19302' }]),
    ).toBeNull();
  });

  it('normalizes ICE servers and bridges SDP offer/answer, local/remote descriptions, ICE candidates, and state events', async () => {
    setGlobalRtcPeerConnection(FakeNativePeerConnection);

    const urlsArray = ['turn:a.example:3478', 'turns:b.example:5349'];
    const pc = defaultCreateRtcPeerConnection([
      { urls: 'stun:stun.example:19302' },
      { urls: urlsArray, username: 'alice', credential: 'secret' },
    ]);
    expect(pc).not.toBeNull();
    if (pc === null) return;

    // Mutating caller array after construction must not mutate normalized config
    urlsArray.push('turn:mutated.example:3478');

    const rawPc = FakeNativePeerConnection.instances[0];
    expect(rawPc).toBeDefined();
    if (rawPc === undefined) return;

    expect(rawPc.config).toEqual({
      iceServers: [
        { urls: 'stun:stun.example:19302' },
        {
          urls: ['turn:a.example:3478', 'turns:b.example:5349'],
          username: 'alice',
          credential: 'secret',
        },
      ],
    });

    // State getters default to 'new' when native values are undefined
    expect(pc.connectionState).toBe('connecting');
    expect(pc.iceConnectionState).toBe('checking');
    rawPc.connectionState = undefined;
    rawPc.iceConnectionState = undefined;
    expect(pc.connectionState).toBe('new');
    expect(pc.iceConnectionState).toBe('new');

    // Offer/answer bridging including missing sdp fallback to ''
    expect(await pc.createOffer()).toEqual({
      type: 'offer',
      sdp: 'v=0\r\no=offer',
    });
    expect(await pc.createAnswer()).toEqual({
      type: 'answer',
      sdp: 'v=0\r\no=answer',
    });
    FakeNativePeerConnection.nextOfferResult = {};
    FakeNativePeerConnection.nextAnswerResult = {};
    expect(await pc.createOffer()).toEqual({ type: 'offer', sdp: '' });
    expect(await pc.createAnswer()).toEqual({ type: 'answer', sdp: '' });

    await pc.setLocalDescription({ type: 'offer', sdp: 'local-sdp' });
    await pc.setRemoteDescription({ type: 'answer', sdp: 'remote-sdp' });
    expect(rawPc.localDescriptions).toEqual([{ type: 'offer', sdp: 'local-sdp' }]);
    expect(rawPc.remoteDescriptions).toEqual([{ type: 'answer', sdp: 'remote-sdp' }]);

    // addIceCandidate forwards only defined optional fields (preserving null)
    await pc.addIceCandidate({ candidate: 'cand:1' });
    await pc.addIceCandidate({
      candidate: 'cand:2',
      sdpMid: '0',
      sdpMLineIndex: 1,
      usernameFragment: null,
    });
    expect(rawPc.addedCandidates).toEqual([
      { candidate: 'cand:1' },
      {
        candidate: 'cand:2',
        sdpMid: '0',
        sdpMLineIndex: 1,
        usernameFragment: null,
      },
    ]);

    // Native onicecandidate filtering and normalization
    const iceEvents: ({ readonly candidate: unknown })[] = [];
    pc.onicecandidate = (ev) => iceEvents.push(ev);
    rawPc.onicecandidate?.({
      candidate: {
        candidate: 'candidate:1 1 udp 123 127.0.0.1 9999 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
        usernameFragment: 'ufrag',
      },
    });
    rawPc.onicecandidate?.({
      candidate: {
        candidate: 'candidate:2',
        sdpMid: 42,
        sdpMLineIndex: 'bad',
        usernameFragment: false,
      },
    });
    rawPc.onicecandidate?.({ candidate: null });
    rawPc.onicecandidate?.({ candidate: { noCandidateField: true } });
    expect(iceEvents).toEqual([
      {
        candidate: {
          candidate: 'candidate:1 1 udp 123 127.0.0.1 9999 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
          usernameFragment: 'ufrag',
        },
      },
      { candidate: { candidate: 'candidate:2' } },
      { candidate: null },
      { candidate: null },
    ]);

    // State change event forwarding
    let connChanges = 0;
    let iceChanges = 0;
    pc.onconnectionstatechange = () => {
      connChanges += 1;
    };
    pc.oniceconnectionstatechange = () => {
      iceChanges += 1;
    };
    rawPc.onconnectionstatechange?.();
    rawPc.oniceconnectionstatechange?.();
    expect(connChanges).toBe(1);
    expect(iceChanges).toBe(1);

    // Idempotent close nulls all native & adapter handlers
    pc.close();
    pc.close();
    expect(rawPc.closeCalls).toBe(2);
    expect(rawPc.onicecandidate).toBeNull();
    expect(rawPc.ondatachannel).toBeNull();
    expect(rawPc.onconnectionstatechange).toBeNull();
    expect(rawPc.oniceconnectionstatechange).toBeNull();
    expect(pc.onicecandidate).toBeNull();
    expect(pc.ondatachannel).toBeNull();
    expect(pc.onconnectionstatechange).toBeNull();
    expect(pc.oniceconnectionstatechange).toBeNull();
  });

  it('bridges DataChannel creation, remote ondatachannel, exact ArrayBuffer slicing, binaryType guards, events, and idempotent teardown', () => {
    setGlobalRtcPeerConnection(FakeNativePeerConnection);
    const pc = defaultCreateRtcPeerConnection([]);
    expect(pc).not.toBeNull();
    if (pc === null) return;

    const rawPc = FakeNativePeerConnection.instances[0]!;

    // Default init when omitted
    const dcDefault = pc.createDataChannel('ironstep-default');
    expect(rawPc.createdChannels[0]?.init).toEqual({
      ordered: false,
      maxRetransmits: 0,
    });
    expect(dcDefault.label).toBe('ironstep-default');
    expect(dcDefault.binaryType).toBe('arraybuffer');

    // binaryType setter accepts only 'arraybuffer' or 'blob'
    dcDefault.binaryType = 'blob';
    expect(dcDefault.binaryType).toBe('blob');
    dcDefault.binaryType = 'invalid-type';
    expect(dcDefault.binaryType).toBe('blob');
    dcDefault.binaryType = 'arraybuffer';
    expect(dcDefault.binaryType).toBe('arraybuffer');

    // Explicit init with and without maxRetransmits
    pc.createDataChannel('ordered-reliable', { ordered: true });
    expect(rawPc.createdChannels[1]?.init).toEqual({ ordered: true });
    pc.createDataChannel('partial', { ordered: false, maxRetransmits: 2 });
    expect(rawPc.createdChannels[2]?.init).toEqual({
      ordered: false,
      maxRetransmits: 2,
    });

    // Invalid native channel throws
    FakeNativePeerConnection.nextCreateDataChannelResult = { notAChannel: true };
    expect(() => pc.createDataChannel('broken')).toThrow(
      'RTCPeerConnection.createDataChannel returned an invalid channel',
    );

    // send() zero-copy for full ArrayBuffer view, exact copy for sub-view Uint8Array
    const rawDc = rawPc.createdChannels[0]!;
    const fullBytes = new Uint8Array([10, 20, 30, 40]);
    dcDefault.send(fullBytes);
    expect(rawDc.sentBuffers[0]).toBe(fullBytes.buffer);

    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const subview = backing.subarray(2, 5);
    dcDefault.send(subview);
    expect(rawDc.sentBuffers[1]).not.toBe(backing.buffer);
    expect(Array.from(new Uint8Array(rawDc.sentBuffers[1]!))).toEqual([3, 4, 5]);

    // Event forwarding on local channel
    const events: string[] = [];
    const received: unknown[] = [];
    dcDefault.onopen = () => events.push('open');
    dcDefault.onclose = () => events.push('close');
    dcDefault.onerror = (err) => events.push(`error:${String(err)}`);
    dcDefault.onmessage = (ev) => received.push(ev.data);

    rawDc.readyState = 'open';
    expect(dcDefault.readyState).toBe('open');
    rawDc.onopen?.();
    const abPayload = new Uint8Array([7, 8, 9]).buffer;
    const u8Payload = new Uint8Array([11, 12]);
    rawDc.onmessage?.({ data: abPayload });
    rawDc.onmessage?.({ data: u8Payload });
    rawDc.onerror?.('dc-boom');
    rawDc.onclose?.();

    expect(events).toEqual(['open', 'error:dc-boom', 'close']);
    expect(received).toEqual([abPayload, u8Payload]);

    // Remote ondatachannel ignores invalid objects and wraps valid NativeRtcDataChannel
    const remoteChannels: string[] = [];
    pc.ondatachannel = (ev) => {
      remoteChannels.push(ev.channel.label);
      expect(ev.channel.binaryType).toBe('arraybuffer');
    };
    rawPc.ondatachannel?.({ channel: null });
    rawPc.ondatachannel?.({ channel: { label: 'missing-send' } });
    const incomingNative = new FakeNativeDataChannel('remote-ch');
    rawPc.ondatachannel?.({ channel: incomingNative });
    expect(remoteChannels).toEqual(['remote-ch']);

    // Idempotent DataChannel close clears native and adapter handlers
    dcDefault.close();
    dcDefault.close();
    expect(rawDc.closeCalls).toBe(2);
    expect(rawDc.onopen).toBeNull();
    expect(rawDc.onclose).toBeNull();
    expect(rawDc.onerror).toBeNull();
    expect(rawDc.onmessage).toBeNull();
    expect(dcDefault.onopen).toBeNull();
    expect(dcDefault.onclose).toBeNull();
    expect(dcDefault.onerror).toBeNull();
    expect(dcDefault.onmessage).toBeNull();
  });

  it('roundtrips and validates ICE candidate and SDP signal codecs', () => {
    const fullCandidate = {
      candidate: 'candidate:0 1 UDP 2122252543 192.0.2.1 54400 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
      usernameFragment: 'abcd',
    };
    expect(decodeIceCandidateSignal(encodeIceCandidateSignal(fullCandidate))).toEqual(
      fullCandidate,
    );

    const minimalCandidate = { candidate: 'candidate:minimal' };
    expect(
      decodeIceCandidateSignal(encodeIceCandidateSignal(minimalCandidate)),
    ).toEqual(minimalCandidate);

    const nullableCandidate = {
      candidate: 'candidate:nullable',
      sdpMid: null,
      sdpMLineIndex: null,
      usernameFragment: null,
    };
    expect(
      decodeIceCandidateSignal(encodeIceCandidateSignal(nullableCandidate)),
    ).toEqual(nullableCandidate);

    // Invalid UTF-8, invalid JSON, non-object JSON, missing candidate string
    expect(decodeIceCandidateSignal(new Uint8Array([0xff, 0xfe]))).toBeNull();
    expect(
      decodeIceCandidateSignal(new TextEncoder().encode('{not-json')),
    ).toBeNull();
    expect(
      decodeIceCandidateSignal(new TextEncoder().encode('["candidate"]')),
    ).toBeNull();
    expect(
      decodeIceCandidateSignal(new TextEncoder().encode('{"candidate":123}')),
    ).toBeNull();
    expect(
      decodeIceCandidateSignal(new TextEncoder().encode('{}')),
    ).toBeNull();

    // Malformed optional fields are omitted rather than throwing
    expect(
      decodeIceCandidateSignal(
        new TextEncoder().encode(
          JSON.stringify({
            candidate: 'c1',
            sdpMid: 99,
            sdpMLineIndex: '0',
            usernameFragment: true,
          }),
        ),
      ),
    ).toEqual({ candidate: 'c1' });

    // SDP encode/decode
    const sdp = 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\n';
    expect(decodeSdpSignal(encodeSdpSignal(sdp))).toBe(sdp);
    expect(decodeSdpSignal(new Uint8Array(0))).toBeNull();
    expect(decodeSdpSignal(new Uint8Array([0xc3, 0x28]))).toBeNull();
  });
});
