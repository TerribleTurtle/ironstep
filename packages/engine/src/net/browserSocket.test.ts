import { afterEach, describe, expect, it } from 'vitest';
import { CLOSE_REASON_SUPERSEDED } from '../protocol/index.ts';
import {
  defaultOpenBrowserSocket,
  formatDisconnectReason,
  isPlainRecord,
  resolveDefaultOrigin,
  toWebSocketOrigin,
} from './browserSocket.ts';

type ListenerFn = (event: unknown) => void;

class FakeWebSocket {
  public static instances: FakeWebSocket[] = [];
  public static rejectObjectSecondArg = false;

  public readonly url: string;
  public readonly secondArg: unknown;
  public binaryType = 'blob';
  public readyState = 0;
  public readonly sent: (string | Uint8Array)[] = [];
  public readonly closeCalls: { readonly code?: number; readonly reason?: string }[] = [];
  public throwOnClose = false;
  private readonly listeners = new Map<string, ListenerFn[]>();

  public constructor(url: string, secondArg?: unknown) {
    if (
      FakeWebSocket.rejectObjectSecondArg &&
      typeof secondArg === 'object' &&
      secondArg !== null &&
      !Array.isArray(secondArg)
    ) {
      throw new TypeError('Options object not supported in browser-style WebSocket');
    }
    this.url = url;
    this.secondArg = secondArg;
    FakeWebSocket.instances.push(this);
  }

  public addEventListener(type: string, listener: ListenerFn): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  public emit(type: string, event: unknown = {}): void {
    const list = this.listeners.get(type) ?? [];
    for (const listener of list) {
      listener(event);
    }
  }

  public send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  public close(code?: number, reason?: string): void {
    this.closeCalls.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    if (this.throwOnClose) {
      throw new Error('Socket already closed');
    }
    this.readyState = 3;
  }
}

const ORIG_WS_DESC = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
const ORIG_WINDOW_DESC = Object.getOwnPropertyDescriptor(globalThis, 'window');
const ORIG_DOC_DESC = Object.getOwnPropertyDescriptor(globalThis, 'document');
const ORIG_LOC_DESC = Object.getOwnPropertyDescriptor(globalThis, 'location');

function restoreGlobal(
  key: 'WebSocket' | 'window' | 'document' | 'location',
  desc: PropertyDescriptor | undefined,
): void {
  if (desc !== undefined) {
    Object.defineProperty(globalThis, key, desc);
  } else {
    Reflect.deleteProperty(globalThis, key);
  }
}

function setGlobal(key: string, value: unknown): void {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('browserSocket', () => {
  afterEach(() => {
    restoreGlobal('WebSocket', ORIG_WS_DESC);
    restoreGlobal('window', ORIG_WINDOW_DESC);
    restoreGlobal('document', ORIG_DOC_DESC);
    restoreGlobal('location', ORIG_LOC_DESC);
    FakeWebSocket.instances = [];
    FakeWebSocket.rejectObjectSecondArg = false;
  });

  it('checks isPlainRecord, formatDisconnectReason, resolveDefaultOrigin, and toWebSocketOrigin', () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord(Object.create(null))).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord('str')).toBe(false);
    expect(isPlainRecord(42)).toBe(false);

    expect(
      formatDisconnectReason('room-1', 4001, CLOSE_REASON_SUPERSEDED),
    ).toBe('Disconnected: this room seat was opened in another tab or window.');
    expect(formatDisconnectReason('room-1', 1008, 'Invalid token')).toBe(
      'Disconnected: Invalid token',
    );
    expect(formatDisconnectReason('room-1', 1006, '')).toBe(
      'Disconnected from room "room-1" (code 1006).',
    );
    expect(formatDisconnectReason('', 1000, '')).toBe(
      'Disconnected from room (code 1000).',
    );
    expect(formatDisconnectReason(null, 1001, '')).toBe(
      'Disconnected from room (code 1001).',
    );

    expect(toWebSocketOrigin('https://game.example.com:8443')).toBe(
      'wss://game.example.com:8443',
    );
    expect(toWebSocketOrigin('http://127.0.0.1:8787')).toBe(
      'ws://127.0.0.1:8787',
    );
    expect(toWebSocketOrigin('wss://already.ws')).toBe('wss://already.ws');

    Reflect.deleteProperty(globalThis, 'location');
    expect(resolveDefaultOrigin()).toBe('http://example.com');
    setGlobal('location', { origin: '' });
    expect(resolveDefaultOrigin()).toBe('http://example.com');
    setGlobal('location', { origin: 'https://nullswarm.example.test' });
    expect(resolveDefaultOrigin()).toBe('https://nullswarm.example.test');
  });

  it('derives Origin header in headless Node, falls back to WHATWG protocol array when unsupported or in browser, and opens cleanly', async () => {
    setGlobal('WebSocket', FakeWebSocket);
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');

    // 1. Headless Node passes { protocols, headers: { Origin } } for wss://
    const openCalls: number[] = [];
    const p1 = defaultOpenBrowserSocket(
      'wss://relay.example.com:8443/api/rooms/abc/ws',
      ['ironstep.v1', 'ironstep-token.deadbeef'],
      {
        onOpen: () => openCalls.push(1),
        onMessage: () => {},
        onClose: () => {},
        onError: () => {},
      },
    );
    const ws1 = FakeWebSocket.instances[0]!;
    expect(ws1.binaryType).toBe('arraybuffer');
    expect(ws1.secondArg).toEqual({
      protocols: ['ironstep.v1', 'ironstep-token.deadbeef'],
      headers: { Origin: 'https://relay.example.com:8443' },
    });
    ws1.readyState = 1;
    ws1.emit('open');
    // Duplicate open event must be ignored
    ws1.emit('open');
    await p1;
    expect(openCalls).toEqual([1]);

    // 2. Headless Node falls back to standard protocol array when WebSocket ctor rejects options object
    FakeWebSocket.rejectObjectSecondArg = true;
    const p2 = defaultOpenBrowserSocket(
      'ws://localhost:8787/api/rooms/abc/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: () => {},
        onClose: () => {},
        onError: () => {},
      },
    );
    const ws2 = FakeWebSocket.instances[1]!;
    expect(ws2.secondArg).toEqual(['ironstep.v1']);
    ws2.readyState = 1;
    ws2.emit('open');
    await p2;

    // 3. Browser environment (window defined) uses standard protocol array directly
    FakeWebSocket.rejectObjectSecondArg = false;
    setGlobal('window', {});
    const p3 = defaultOpenBrowserSocket(
      'ws://localhost:8787/api/rooms/abc/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: () => {},
        onClose: () => {},
        onError: () => {},
      },
    );
    const ws3 = FakeWebSocket.instances[2]!;
    expect(ws3.secondArg).toEqual(['ironstep.v1']);
    ws3.readyState = 1;
    ws3.emit('open');
    await p3;

    // 4. Malformed URL in headless Node falls back cleanly to standard constructor
    Reflect.deleteProperty(globalThis, 'window');
    const p4 = defaultOpenBrowserSocket('not-a-valid-url', ['ironstep.v1'], {
      onOpen: () => {},
      onMessage: () => {},
      onClose: () => {},
      onError: () => {},
    });
    const ws4 = FakeWebSocket.instances[3]!;
    expect(ws4.secondArg).toEqual(['ironstep.v1']);
    ws4.readyState = 1;
    ws4.emit('open');
    await p4;
  });

  it('handles string, ArrayBuffer, Uint8Array, ordered Blob, failing Blob, and unsupported payloads', async () => {
    setGlobal('WebSocket', FakeWebSocket);

    const messages: (ArrayBuffer | Uint8Array | string)[] = [];
    const errors: string[] = [];

    const connPromise = defaultOpenBrowserSocket(
      'ws://127.0.0.1:8787/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: (data) => messages.push(data),
        onClose: () => {},
        onError: (msg) => errors.push(msg),
      },
    );
    const ws = FakeWebSocket.instances[0]!;
    ws.readyState = 1;
    ws.emit('open');
    const conn = await connPromise;

    // String payload
    ws.emit('message', { data: 'pong' });
    // ArrayBuffer payload
    ws.emit('message', { data: new Uint8Array([1, 2, 3]).buffer });
    // Uint8Array subview payload
    const backed = new Uint8Array([9, 10, 11, 12, 13]).subarray(1, 4);
    ws.emit('message', { data: backed });
    // Unsupported payloads ignored silently
    ws.emit('message', { data: 12345 });
    ws.emit('message', { data: { unexpected: true } });
    ws.emit('message', { data: null });

    expect(messages).toHaveLength(3);
    expect(messages[0]).toBe('pong');
    expect(messages[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(messages[1] instanceof Uint8Array ? messages[1] : [])).toEqual([
      1, 2, 3,
    ]);
    expect(messages[2]).toBeInstanceOf(Uint8Array);
    expect(Array.from(messages[2] instanceof Uint8Array ? messages[2] : [])).toEqual([
      10, 11, 12,
    ]);

    // Consecutive Blobs preserve strict arrival order even if second resolves faster
    const firstDeferred: { resolve: ((ab: ArrayBuffer) => void) | null } = {
      resolve: null,
    };
    const slowBlob = new Blob([new Uint8Array([0xaa])]);
    Object.defineProperty(slowBlob, 'arrayBuffer', {
      value: () =>
        new Promise<ArrayBuffer>((resolve) => {
          firstDeferred.resolve = resolve;
        }),
    });
    const fastBlob = new Blob([new Uint8Array([0xbb, 0xcc])]);
    const brokenBlob = new Blob([]);
    Object.defineProperty(brokenBlob, 'arrayBuffer', {
      value: async () => {
        throw new Error('corrupt blob');
      },
    });

    ws.emit('message', { data: slowBlob });
    ws.emit('message', { data: fastBlob });
    ws.emit('message', { data: brokenBlob });
    await flushMicrotasks();
    // Neither blob delivered before first resolves
    expect(messages).toHaveLength(3);

    expect(firstDeferred.resolve).not.toBeNull();
    firstDeferred.resolve?.(new Uint8Array([0xaa]).buffer);
    await new Promise((r) => setTimeout(r, 10));
    await flushMicrotasks();

    expect(messages).toHaveLength(5);
    expect(Array.from(messages[3] instanceof Uint8Array ? messages[3] : [])).toEqual([
      0xaa,
    ]);
    expect(Array.from(messages[4] instanceof Uint8Array ? messages[4] : [])).toEqual([
      0xbb, 0xcc,
    ]);
    expect(errors).toEqual([
      'Room WebSocket binary frame read failed: corrupt blob',
    ]);

    // In-flight Blob read that finishes after close() is suppressed
    const lateDeferred: { resolve: ((ab: ArrayBuffer) => void) | null } = {
      resolve: null,
    };
    const lateBlob = new Blob([]);
    Object.defineProperty(lateBlob, 'arrayBuffer', {
      value: () =>
        new Promise<ArrayBuffer>((resolve) => {
          lateDeferred.resolve = resolve;
        }),
    });
    ws.emit('message', { data: lateBlob });
    await flushMicrotasks(4);
    conn.close(1000, 'done');
    expect(lateDeferred.resolve).not.toBeNull();
    lateDeferred.resolve?.(new Uint8Array([0xff]).buffer);
    await flushMicrotasks();
    expect(messages).toHaveLength(5);
  });

  it('guards send() when not OPEN or after close, slices Uint8Array/SharedArrayBuffer payloads, and keeps close() idempotent', async () => {
    setGlobal('WebSocket', FakeWebSocket);
    const closes: { code: number; reason: string }[] = [];
    const errors: string[] = [];

    const connPromise = defaultOpenBrowserSocket(
      'ws://127.0.0.1:8787/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code, reason) => closes.push({ code, reason }),
        onError: (msg) => errors.push(msg),
      },
    );
    const ws = FakeWebSocket.instances[0]!;
    ws.readyState = 1;
    ws.emit('open');
    const conn = await connPromise;

    // Sends string and exact Uint8Array subview while OPEN
    conn.send('ping');
    const sub = new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4);
    conn.send(sub);

    // SharedArrayBuffer-backed Uint8Array is copied cleanly to ArrayBuffer-backed Uint8Array
    if (typeof SharedArrayBuffer !== 'undefined') {
      const sab = new SharedArrayBuffer(3);
      const sabView = new Uint8Array(sab);
      sabView.set([7, 8, 9]);
      conn.send(sabView);
    }

    expect(ws.sent[0]).toBe('ping');
    expect(ws.sent[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(ws.sent[1] instanceof Uint8Array ? ws.sent[1] : [])).toEqual([
      2, 3, 4,
    ]);
    if (typeof SharedArrayBuffer !== 'undefined') {
      expect(ws.sent[2]).toBeInstanceOf(Uint8Array);
      expect(
        ws.sent[2] instanceof Uint8Array ? ws.sent[2].buffer : null,
      ).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(ws.sent[2] instanceof Uint8Array ? ws.sent[2] : [])).toEqual([
        7, 8, 9,
      ]);
    }

    // Post-open transport error forwards to onError
    ws.emit('error');
    expect(errors).toEqual(['Room WebSocket transport error']);

    // Guard send() when readyState !== 1
    const sentBeforeNotOpen = ws.sent.length;
    ws.readyState = 2;
    conn.send('dropped-closing');
    expect(ws.sent).toHaveLength(sentBeforeNotOpen);

    // Remote close event notifies onClose and blocks further sends even if readyState flickers
    ws.readyState = 1;
    ws.emit('close', { code: 1001, reason: 'going away' });
    expect(closes).toEqual([{ code: 1001, reason: 'going away' }]);
    conn.send('dropped-after-close');
    expect(ws.sent).toHaveLength(sentBeforeNotOpen);

    // Explicit close() with and without args is idempotent and swallows ws.close() throws
    ws.throwOnClose = true;
    expect(() => conn.close()).not.toThrow();
    expect(() => conn.close(1000, 'bye')).not.toThrow();
    expect(ws.closeCalls).toEqual([{}, { code: 1000, reason: 'bye' }]);
  });

  it('rejects handshake promise on pre-open close or error without firing post-open callbacks', async () => {
    setGlobal('WebSocket', FakeWebSocket);

    const onCloseCalls: number[] = [];
    const onErrorCalls: string[] = [];

    // 1. Pre-open close with code & reason
    const pClose = defaultOpenBrowserSocket(
      'ws://127.0.0.1:8787/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code) => onCloseCalls.push(code),
        onError: (msg) => onErrorCalls.push(msg),
      },
    );
    FakeWebSocket.instances[0]!.emit('close', { code: 1008, reason: 'Bad token' });
    await expect(pClose).rejects.toThrow(
      'Room WebSocket handshake closed before open (code 1008: Bad token)',
    );

    // 2. Pre-open close with missing code/reason defaults to 1006
    const pCloseDefault = defaultOpenBrowserSocket(
      'ws://127.0.0.1:8787/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code) => onCloseCalls.push(code),
        onError: (msg) => onErrorCalls.push(msg),
      },
    );
    FakeWebSocket.instances[1]!.emit('close', {});
    await expect(pCloseDefault).rejects.toThrow(
      'Room WebSocket handshake closed before open (code 1006)',
    );

    // 3. Pre-open error followed by close settles once with handshake error
    const pErr = defaultOpenBrowserSocket(
      'ws://127.0.0.1:8787/ws',
      ['ironstep.v1'],
      {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code) => onCloseCalls.push(code),
        onError: (msg) => onErrorCalls.push(msg),
      },
    );
    FakeWebSocket.instances[2]!.emit('error');
    FakeWebSocket.instances[2]!.emit('close', { code: 1006, reason: '' });
    await expect(pErr).rejects.toThrow('Room WebSocket handshake failed');

    expect(onCloseCalls).toEqual([]);
    expect(onErrorCalls).toEqual([]);
  });
});
