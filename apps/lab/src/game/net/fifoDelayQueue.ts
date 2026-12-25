/**
 * Monotonic FIFO delay queue preserving strict TCP/WebSocket message ordering
 * under arbitrary RTT jitter. Uses a single head timer and drains strictly from
 * index 0 so browser `setTimeout` rounding or coalescing can never invert two frames.
 */
interface QueuedDelivery {
  readonly deliverAtMs: number;
  readonly fn: () => void;
}

export class FifoDelayQueue {
  private readonly queue: QueuedDelivery[] = [];
  private lastScheduledDeliverAtMs = 0;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private clearEpoch = 0;
  private draining = false;
  private disposed = false;
  private readonly nowMs: () => number;

  public constructor(nowMs: () => number = () => performance.now()) {
    this.nowMs = nowMs;
  }

  public enqueue(delayMs: number, fn: () => void): number {
    if (this.disposed) return 0;
    const now = this.nowMs();
    const clampedDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    const rawTarget = now + clampedDelay;
    const deliverAtMs =
      rawTarget >= this.lastScheduledDeliverAtMs
        ? rawTarget
        : this.lastScheduledDeliverAtMs;
    this.lastScheduledDeliverAtMs = deliverAtMs;
    const effectiveDelayMs = Math.max(0, deliverAtMs - now);

    if (
      effectiveDelayMs === 0 &&
      !this.draining &&
      this.queue.length === 0 &&
      this.timerId === null
    ) {
      const epoch = this.clearEpoch;
      queueMicrotask(() => {
        if (!this.disposed && epoch === this.clearEpoch) fn();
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
    this.lastScheduledDeliverAtMs = 0;
    if (this.timerId !== null) {
      globalThis.clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private armTimer(): void {
    if (this.disposed || this.draining || this.timerId !== null || this.queue.length === 0) {
      return;
    }
    const head = this.queue[0];
    if (head === undefined) return;
    const waitMs = Math.max(0, Math.ceil(head.deliverAtMs - this.nowMs()));
    this.timerId = globalThis.setTimeout(() => {
      this.timerId = null;
      this.drainDue();
    }, waitMs);
  }

  private drainDue(): void {
    if (this.disposed) return;
    this.draining = true;
    try {
      const now = this.nowMs();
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
