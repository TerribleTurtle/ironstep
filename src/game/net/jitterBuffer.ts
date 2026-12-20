import { SIM_TICK_MS } from '../../engine/sim/types.ts';
import type { SwarmCommand } from '../sim/config.ts';
import type { CatchupTickEntry } from './protocol.ts';

export interface TickJitterBufferCallbacks {
  readonly isDisposed: () => boolean;
  readonly onDrainSingle: (entry: CatchupTickEntry) => void;
  readonly onDrainBatch: (entries: readonly CatchupTickEntry[]) => void;
}

/**
 * Fixed-cadence playback cushion that absorbs small WebSocket jitter bursts
 * before draining authoritative server ticks into `RoomSimHost`.
 */
export class TickJitterBuffer {
  private readonly jitterBufferTicks: number;
  private readonly callbacks: TickJitterBufferCallbacks;

  private queue: CatchupTickEntry[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cushionPrimed = false;

  public constructor(
    jitterBufferTicks: number,
    callbacks: TickJitterBufferCallbacks,
  ) {
    this.jitterBufferTicks = Math.max(0, jitterBufferTicks);
    this.callbacks = callbacks;
  }

  public enqueue(
    tick: number,
    commands: readonly SwarmCommand[],
    appliedTick: number,
    immediateFlush: boolean,
  ): void {
    const lastQueued = this.queue[this.queue.length - 1]?.tick ?? appliedTick;
    if (tick <= lastQueued) {
      return;
    }
    this.queue.push({ tick, commands });

    if (this.jitterBufferTicks === 0 || immediateFlush) {
      this.flushAll();
      return;
    }

    if (!this.cushionPrimed) {
      if (this.queue.length >= this.jitterBufferTicks) {
        this.cushionPrimed = true;
        this.scheduleDrain();
      }
      return;
    }

    // If network burst exceeded cushion + 2 ticks, batch-drain excess immediately
    if (this.queue.length > this.jitterBufferTicks + 2) {
      const drainCount = this.queue.length - this.jitterBufferTicks;
      const batch = this.queue.splice(0, drainCount);
      this.callbacks.onDrainBatch(batch);
    }
    this.scheduleDrain();
  }

  public flushAll(): void {
    this.clearTimer();
    this.cushionPrimed = false;
    if (this.queue.length === 0) {
      return;
    }
    const batch = this.queue;
    this.queue = [];
    if (batch.length === 1 && batch[0] !== undefined) {
      this.callbacks.onDrainSingle(batch[0]);
    } else {
      this.callbacks.onDrainBatch(batch);
    }
  }

  public clear(): void {
    this.clearTimer();
    this.cushionPrimed = false;
    this.queue = [];
  }

  private scheduleDrain(): void {
    if (this.timer !== null || this.queue.length === 0) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.callbacks.isDisposed() || this.queue.length === 0) {
        this.cushionPrimed = false;
        return;
      }
      const next = this.queue.shift();
      if (next !== undefined) {
        this.callbacks.onDrainSingle(next);
      }
      if (this.queue.length > 0) {
        this.scheduleDrain();
      } else {
        this.cushionPrimed = false;
      }
    }, SIM_TICK_MS);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
