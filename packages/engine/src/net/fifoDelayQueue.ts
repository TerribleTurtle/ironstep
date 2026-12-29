import { defaultOpenBrowserSocket } from './browserSocket.ts';
import type { OpenRoomSocketFn } from './browserSocket.ts';

/**
 * Clock and timer adapter for deterministic testing and virtualized transports
 * using {@link FifoDelayQueue}.
 */
export interface FifoDelayScheduler {
  now(): number;
  scheduleTimeout(cb: () => void, delayMs: number): () => void;
}

interface QueuedDelivery {
  readonly deliverAtMs: number;
  readonly fn: () => void;
}

function defaultNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function createDefaultScheduler(
  nowMs: () => number = defaultNowMs,
): FifoDelayScheduler {
  return {
    now: nowMs,
    scheduleTimeout: (cb, delayMs) => {
      const id = globalThis.setTimeout(cb, delayMs);
      return () => {
        globalThis.clearTimeout(id);
      };
    },
  };
}

/**
 * Monotonic FIFO delay queue preserving strict TCP/WebSocket message ordering
 * under arbitrary RTT jitter. Uses a single head timer and drains strictly from
 * index 0 so timer rounding or coalescing can never invert two frames.
 */
export class FifoDelayQueue {
  private readonly queue: QueuedDelivery[] = [];
  private lastScheduledDeliverAtMs = 0;
  private cancelTimer: (() => void) | null = null;
  private pendingMicrotasks = 0;
  private clearEpoch = 0;
  private draining = false;
  private disposed = false;
  private readonly scheduler: FifoDelayScheduler;

  public constructor(
    schedulerOrNow?: (() => number) | FifoDelayScheduler,
  ) {
    if (schedulerOrNow === undefined) {
      this.scheduler = createDefaultScheduler();
    } else if (typeof schedulerOrNow === 'function') {
      this.scheduler = createDefaultScheduler(schedulerOrNow);
    } else {
      this.scheduler = schedulerOrNow;
    }
  }

  public isEmpty(): boolean {
    return (
      this.queue.length === 0 &&
      this.cancelTimer === null &&
      this.pendingMicrotasks === 0
    );
  }

  public enqueue(
    delayMs: number,
    fn: () => void,
    allowMicrotask = true,
  ): number {
    if (this.disposed) return 0;
    const now = this.scheduler.now();
    const clampedDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    const rawTarget = now + clampedDelay;
    const deliverAtMs =
      rawTarget >= this.lastScheduledDeliverAtMs
        ? rawTarget
        : this.lastScheduledDeliverAtMs;
    this.lastScheduledDeliverAtMs = deliverAtMs;
    const effectiveDelayMs = Math.max(0, deliverAtMs - now);

    if (
      allowMicrotask &&
      effectiveDelayMs === 0 &&
      !this.draining &&
      this.queue.length === 0 &&
      this.cancelTimer === null
    ) {
      const epoch = this.clearEpoch;
      this.pendingMicrotasks += 1;
      queueMicrotask(() => {
        if (!this.disposed && epoch === this.clearEpoch) {
          this.pendingMicrotasks = Math.max(0, this.pendingMicrotasks - 1);
          fn();
        }
      });
      return 0;
    }

    this.queue.push({ deliverAtMs, fn });
    this.armTimer();
    return effectiveDelayMs;
  }

  public clear(): void {
    this.clearEpoch += 1;
    this.queue.length = 0;
    this.pendingMicrotasks = 0;
    this.lastScheduledDeliverAtMs = 0;
    if (this.cancelTimer !== null) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private armTimer(): void {
    if (
      this.disposed ||
      this.draining ||
      this.cancelTimer !== null ||
      this.queue.length === 0
    ) {
      return;
    }
    const head = this.queue[0];
    if (head === undefined) return;
    const waitMs = Math.max(0, Math.ceil(head.deliverAtMs - this.scheduler.now()));
    this.cancelTimer = this.scheduler.scheduleTimeout(() => {
      this.cancelTimer = null;
      this.drainDue();
    }, waitMs);
  }

  private drainDue(): void {
    if (this.disposed) return;
    this.draining = true;
    try {
      const now = this.scheduler.now();
      while (this.queue.length > 0 && !this.disposed) {
        const head = this.queue[0];
        if (head === undefined) break;
        if (head.deliverAtMs > now + 0.5) {
          break;
        }
        this.queue.shift();
        head.fn();
      }
    } finally {
      this.draining = false;
      if (this.queue.length > 0 && !this.disposed) {
        this.armTimer();
      }
    }
  }
}

export type ImpairedSocketDirection = 'up' | 'down';

export interface ImpairedOpenSocketOptions {
  readonly sampleDelayMs: (
    direction: ImpairedSocketDirection,
    byteLength: number,
  ) => number;
  readonly baseOpenSocket?: OpenRoomSocketFn;
  readonly scheduler?: (() => number) | FifoDelayScheduler;
  readonly allowSyncFastPath?: boolean;
}

/**
 * Wraps an {@link OpenRoomSocketFn} with strict {@link FifoDelayQueue} latency/jitter
 * impairment on both outbound and inbound frames so frame ordering is preserved even
 * when impairment profiles drop to 0 ms mid-flight.
 */
export function createImpairedOpenSocketFn(
  options: ImpairedOpenSocketOptions,
): OpenRoomSocketFn {
  const baseOpenSocket = options.baseOpenSocket ?? defaultOpenBrowserSocket;
  const allowSyncFastPath = options.allowSyncFastPath ?? true;

  return async (url, protocols, handlers) => {
    let closed = false;
    const upQueue = new FifoDelayQueue(options.scheduler);
    const downQueue = new FifoDelayQueue(options.scheduler);

    const disposeQueues = (): void => {
      closed = true;
      upQueue.dispose();
      downQueue.dispose();
    };

    let inner;
    try {
      inner = await baseOpenSocket(url, protocols, {
        onOpen: () => handlers.onOpen(),
        onClose: (code, reason) => {
          disposeQueues();
          handlers.onClose(code, reason);
        },
        onError: (msg) => handlers.onError(msg),
        onMessage: (data) => {
          if (closed) return;
          const byteLength = typeof data === 'string' ? data.length : data.byteLength;
          const delayMs = options.sampleDelayMs('down', byteLength);
          if (allowSyncFastPath && delayMs <= 0 && downQueue.isEmpty()) {
            handlers.onMessage(data);
            return;
          }
          downQueue.enqueue(delayMs, () => {
            if (!closed) handlers.onMessage(data);
          });
        },
      });
    } catch (err) {
      disposeQueues();
      throw err;
    }

    return {
      send: (payload) => {
        if (closed) return;
        if (typeof payload === 'string') {
          inner.send(payload);
          return;
        }
        const delayMs = options.sampleDelayMs('up', payload.byteLength);
        if (allowSyncFastPath && delayMs <= 0 && upQueue.isEmpty()) {
          inner.send(payload);
          return;
        }
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        upQueue.enqueue(delayMs, () => {
          if (!closed) inner.send(copy);
        });
      },
      close: (code, reason) => {
        disposeQueues();
        inner.close(code, reason);
      },
    };
  };
}
