import { describe, expect, it, vi } from 'vitest';
import type {
  OpenRoomSocketFn,
  RoomSocketHandlers,
} from './browserSocket.ts';
import {
  FifoDelayQueue,
  createImpairedOpenSocketFn,
} from './fifoDelayQueue.ts';
import type {
  FifoDelayScheduler,
  ImpairedSocketDirection,
} from './fifoDelayQueue.ts';

class ManualFifoScheduler implements FifoDelayScheduler {
  private currentMs = 1_000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { readonly dueAtMs: number; readonly cb: () => void }
  >();

  public now(): number {
    return this.currentMs;
  }

  public scheduleTimeout(cb: () => void, delayMs: number): () => void {
    const id = this.nextId++;
    this.timers.set(id, {
      dueAtMs: this.currentMs + Math.max(0, delayMs),
      cb,
    });
    return () => {
      this.timers.delete(id);
    };
  }

  public get pendingCount(): number {
    return this.timers.size;
  }

  public advanceBy(ms: number): void {
    const targetMs = this.currentMs + ms;
    while (true) {
      let nextId: number | null = null;
      let nextDueAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.dueAtMs <= targetMs && entry.dueAtMs < nextDueAt) {
          nextDueAt = entry.dueAtMs;
          nextId = id;
        }
      }
      if (nextId === null) {
        break;
      }
      const entry = this.timers.get(nextId);
      if (entry === undefined) {
        continue;
      }
      this.timers.delete(nextId);
      this.currentMs = Math.max(this.currentMs, entry.dueAtMs);
      entry.cb();
    }
    this.currentMs = targetMs;
  }
}

describe('FifoDelayQueue', () => {
  it('preserves strict FIFO ordering across 300 alternating high/low jitter frames with a custom clock', () => {
    vi.useFakeTimers();
    try {
      let fakeNow = 1_000;
      const q = new FifoDelayQueue(() => fakeNow);
      const delivered: number[] = [];

      const jitterPattern = [180, 40, 175, 35, 190, 30, 145, 75, 160, 50];
      for (let i = 0; i < 300; i += 1) {
        const delay = jitterPattern[i % jitterPattern.length] ?? 100;
        const seq = i;
        q.enqueue(delay, () => delivered.push(seq));
        fakeNow += 33;
        vi.advanceTimersByTime(33);
      }

      fakeNow += 1_000;
      vi.advanceTimersByTime(1_000);

      expect(delivered).toHaveLength(300);
      for (let i = 0; i < delivered.length; i += 1) {
        expect(delivered[i]).toBe(i);
      }
      expect(q.isEmpty()).toBe(true);
      q.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks isEmpty() accurately and supports injectable FifoDelayScheduler', () => {
    const scheduler = new ManualFifoScheduler();
    const q = new FifoDelayQueue(scheduler);
    const delivered: number[] = [];

    expect(q.isEmpty()).toBe(true);
    const eff1 = q.enqueue(100, () => delivered.push(1));
    expect(eff1).toBe(100);
    expect(q.isEmpty()).toBe(false);

    // Lower jitter delay must never overtake queued head
    const eff2 = q.enqueue(10, () => delivered.push(2));
    expect(eff2).toBe(100);
    expect(q.isEmpty()).toBe(false);

    scheduler.advanceBy(50);
    expect(delivered).toEqual([]);
    expect(q.isEmpty()).toBe(false);

    scheduler.advanceBy(50);
    expect(delivered).toEqual([1, 2]);
    expect(q.isEmpty()).toBe(true);
    expect(scheduler.pendingCount).toBe(0);
    q.dispose();
  });

  it('cancels pending timers and delayMs=0 microtasks when clear() is called', async () => {
    const scheduler = new ManualFifoScheduler();
    const q = new FifoDelayQueue(scheduler);
    const delivered: string[] = [];

    q.enqueue(0, () => delivered.push('microtask'));
    expect(q.isEmpty()).toBe(false);
    q.clear();
    expect(q.isEmpty()).toBe(true);
    await Promise.resolve();
    expect(delivered).toEqual([]);

    q.enqueue(80, () => delivered.push('timer'));
    expect(q.isEmpty()).toBe(false);
    expect(scheduler.pendingCount).toBe(1);
    q.clear();
    expect(q.isEmpty()).toBe(true);
    expect(scheduler.pendingCount).toBe(0);
    scheduler.advanceBy(200);
    expect(delivered).toEqual([]);

    // Queue remains usable after clear()
    q.enqueue(25, () => delivered.push('after-clear'));
    scheduler.advanceBy(25);
    expect(delivered).toEqual(['after-clear']);
    q.dispose();
  });

  it('routes delayMs=0 through scheduler when allowMicrotask is false', () => {
    const scheduler = new ManualFifoScheduler();
    const q = new FifoDelayQueue(scheduler);
    const delivered: number[] = [];

    q.enqueue(0, () => delivered.push(1), false);
    expect(delivered).toEqual([]);
    expect(scheduler.pendingCount).toBe(1);
    expect(q.isEmpty()).toBe(false);

    scheduler.advanceBy(0);
    expect(delivered).toEqual([1]);
    expect(q.isEmpty()).toBe(true);
    q.dispose();
  });

  it('cancels all queued deliveries on dispose() and ignores subsequent enqueues', () => {
    const scheduler = new ManualFifoScheduler();
    const q = new FifoDelayQueue(scheduler);
    const delivered: number[] = [];

    q.enqueue(120, () => delivered.push(1));
    q.enqueue(140, () => delivered.push(2));
    q.dispose();
    expect(q.isEmpty()).toBe(true);
    expect(scheduler.pendingCount).toBe(0);

    q.enqueue(10, () => delivered.push(3));
    scheduler.advanceBy(500);
    expect(delivered).toEqual([]);
  });
});

describe('createImpairedOpenSocketFn', () => {
  function createMockBaseSocket(): {
    readonly baseOpenSocket: OpenRoomSocketFn;
    readonly sent: Array<Uint8Array | string>;
    readonly closeCalls: Array<{ readonly code: number | undefined; readonly reason: string | undefined }>;
    readonly emitMessage: (data: ArrayBuffer | Uint8Array | string) => void;
    readonly emitClose: (code: number, reason: string) => void;
    readonly emitError: (msg: string) => void;
  } {
    const sent: Array<Uint8Array | string> = [];
    const closeCalls: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];
    let activeHandlers: RoomSocketHandlers | null = null;

    const baseOpenSocket: OpenRoomSocketFn = (_url, _protocols, handlers) => {
      activeHandlers = handlers;
      handlers.onOpen();
      return {
        send: (data) => {
          sent.push(data);
        },
        close: (code, reason) => {
          closeCalls.push({ code, reason });
        },
      };
    };

    return {
      baseOpenSocket,
      sent,
      closeCalls,
      emitMessage: (data) => {
        activeHandlers?.onMessage(data);
      },
      emitClose: (code, reason) => {
        activeHandlers?.onClose(code, reason);
      },
      emitError: (msg) => {
        activeHandlers?.onError(msg);
      },
    };
  }

  it('never lets a 0ms frame overtake an already-queued high-latency frame in either direction', async () => {
    const scheduler = new ManualFifoScheduler();
    const mock = createMockBaseSocket();
    let activeDelayMs = 100;
    const sampled: Array<{ readonly dir: ImpairedSocketDirection; readonly bytes: number }> = [];

    const openSocket = createImpairedOpenSocketFn({
      baseOpenSocket: mock.baseOpenSocket,
      scheduler,
      sampleDelayMs: (direction, byteLength) => {
        sampled.push({ dir: direction, bytes: byteLength });
        return activeDelayMs;
      },
    });

    const received: Array<ArrayBuffer | Uint8Array | string> = [];
    const sock = await openSocket('ws://example.test/room', ['v1'], {
      onOpen: () => {},
      onMessage: (data) => received.push(data),
      onClose: () => {},
      onError: () => {},
    });

    // Outbound: queue frame 1 at 100ms, switch to 0ms, send frame 2
    sock.send(new Uint8Array([1]));
    activeDelayMs = 0;
    sock.send(new Uint8Array([2]));
    expect(mock.sent).toEqual([]);

    scheduler.advanceBy(100);
    expect(mock.sent.map((p) => (p instanceof Uint8Array ? p[0] : p))).toEqual([1, 2]);

    // Now queue is empty and delay is 0ms -> sync fast path delivers immediately
    sock.send(new Uint8Array([3]));
    expect(mock.sent.map((p) => (p instanceof Uint8Array ? p[0] : p))).toEqual([1, 2, 3]);

    // Inbound: queue frame A at 120ms, switch to 0ms, emit frame B
    activeDelayMs = 120;
    mock.emitMessage(new Uint8Array([10]));
    activeDelayMs = 0;
    mock.emitMessage(new Uint8Array([20]));
    expect(received).toEqual([]);

    scheduler.advanceBy(120);
    expect(received.map((p) => (p instanceof Uint8Array ? p[0] : p))).toEqual([10, 20]);

    // Inbound sync fast path when empty and 0ms
    mock.emitMessage(new Uint8Array([30]));
    expect(received.map((p) => (p instanceof Uint8Array ? p[0] : p))).toEqual([10, 20, 30]);

    expect(sampled.some((s) => s.dir === 'up' && s.bytes === 1)).toBe(true);
    expect(sampled.some((s) => s.dir === 'down' && s.bytes === 1)).toBe(true);
    sock.close(1000, 'done');
  });

  it('clones queued outbound Uint8Array payloads and passes outbound strings through directly', async () => {
    const scheduler = new ManualFifoScheduler();
    const mock = createMockBaseSocket();
    const openSocket = createImpairedOpenSocketFn({
      baseOpenSocket: mock.baseOpenSocket,
      scheduler,
      sampleDelayMs: () => 50,
    });

    const received: Array<ArrayBuffer | Uint8Array | string> = [];
    const sock = await openSocket('ws://example.test/room', [], {
      onOpen: () => {},
      onMessage: (data) => received.push(data),
      onClose: () => {},
      onError: () => {},
    });

    const mutableBuf = new Uint8Array([7, 8, 9]);
    sock.send(mutableBuf);
    // Mutate original buffer before queued delivery fires
    mutableBuf.fill(0);

    // String payload passes through immediately without delaying
    sock.send('ping');
    expect(mock.sent).toEqual(['ping']);

    scheduler.advanceBy(50);
    expect(mock.sent).toHaveLength(2);
    expect(mock.sent[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(mock.sent[1] instanceof Uint8Array ? mock.sent[1] : [])).toEqual([7, 8, 9]);

    // Inbound string message is delivered via queue
    mock.emitMessage('pong');
    expect(received).toEqual([]);
    scheduler.advanceBy(50);
    expect(received).toEqual(['pong']);
    sock.close();
  });

  it('cancels queued frames on both local close() and remote onClose()', async () => {
    const scheduler1 = new ManualFifoScheduler();
    const mock1 = createMockBaseSocket();
    const open1 = createImpairedOpenSocketFn({
      baseOpenSocket: mock1.baseOpenSocket,
      scheduler: scheduler1,
      sampleDelayMs: () => 100,
    });
    const received1: Array<ArrayBuffer | Uint8Array | string> = [];
    const sock1 = await open1('ws://example.test/1', [], {
      onOpen: () => {},
      onMessage: (d) => received1.push(d),
      onClose: () => {},
      onError: () => {},
    });
    sock1.send(new Uint8Array([1]));
    mock1.emitMessage(new Uint8Array([2]));
    sock1.close(1000, 'local');
    scheduler1.advanceBy(500);
    expect(mock1.sent).toEqual([]);
    expect(received1).toEqual([]);
    expect(mock1.closeCalls).toEqual([{ code: 1000, reason: 'local' }]);

    const scheduler2 = new ManualFifoScheduler();
    const mock2 = createMockBaseSocket();
    const open2 = createImpairedOpenSocketFn({
      baseOpenSocket: mock2.baseOpenSocket,
      scheduler: scheduler2,
      sampleDelayMs: () => 100,
    });
    const received2: Array<ArrayBuffer | Uint8Array | string> = [];
    const remoteCloses: Array<{ readonly code: number; readonly reason: string }> = [];
    const sock2 = await open2('ws://example.test/2', [], {
      onOpen: () => {},
      onMessage: (d) => received2.push(d),
      onClose: (code, reason) => remoteCloses.push({ code, reason }),
      onError: () => {},
    });
    sock2.send(new Uint8Array([3]));
    mock2.emitMessage(new Uint8Array([4]));
    mock2.emitClose(1006, 'remote-drop');
    // Subsequent sends after remote close are dropped
    sock2.send(new Uint8Array([5]));
    scheduler2.advanceBy(500);
    expect(mock2.sent).toEqual([]);
    expect(received2).toEqual([]);
    expect(remoteCloses).toEqual([{ code: 1006, reason: 'remote-drop' }]);
  });

  it('always enqueues through FifoDelayQueue when allowSyncFastPath is false', async () => {
    const scheduler = new ManualFifoScheduler();
    const mock = createMockBaseSocket();
    const openSocket = createImpairedOpenSocketFn({
      baseOpenSocket: mock.baseOpenSocket,
      scheduler,
      sampleDelayMs: () => 0,
      allowSyncFastPath: false,
    });

    const received: Array<ArrayBuffer | Uint8Array | string> = [];
    const sock = await openSocket('ws://example.test/no-fast-path', [], {
      onOpen: () => {},
      onMessage: (d) => received.push(d),
      onClose: () => {},
      onError: () => {},
    });

    const mutableBuf = new Uint8Array([42]);
    sock.send(mutableBuf);
    mutableBuf[0] = 99;
    mock.emitMessage(new Uint8Array([77]));

    // Neither delivered synchronously
    expect(mock.sent).toEqual([]);
    expect(received).toEqual([]);

    await Promise.resolve();
    expect(mock.sent.map((p) => (p instanceof Uint8Array ? p[0] : p))).toEqual([42]);
    expect(received.map((p) => (p instanceof Uint8Array ? p[0] : p))).toEqual([77]);
    sock.close();
  });
});
