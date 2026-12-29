import type { CatchupTickEntry } from '../protocol/index.ts';
import { DEFAULT_TICK_HZ, tickHzToMs, validateTickHz } from '../sim/types.ts';
import type { BaseSimCommand } from '../sim/types.ts';
import { defaultNowMs } from './monotonicClock.ts';

export interface TickJitterBufferCallbacks<TCmd extends BaseSimCommand> {
  readonly isDisposed: () => boolean;
  readonly onDrainSingle: (entry: CatchupTickEntry<TCmd>) => void;
  readonly onDrainBatch: (entries: readonly CatchupTickEntry<TCmd>[]) => void;
}

export interface TickJitterBufferOptions {
  readonly tickHz?: number;
  readonly now?: () => number;
  readonly scheduleTimeout?: (cb: () => void, delayMs: number) => () => void;
}

const MAX_DRIFT_RESET_TICKS = 4 as const;

/**
 * Drift-corrected fixed-cadence playback cushion (`20..60 Hz`) that absorbs small
 * WebSocket jitter bursts before draining authoritative server ticks into `LockstepSimHost`.
 */
export class TickJitterBuffer<TCmd extends BaseSimCommand> {
  private readonly jitterBufferTicks: number;
  private readonly callbacks: TickJitterBufferCallbacks<TCmd>;
  private readonly now: () => number;
  private readonly scheduleTimeout: (cb: () => void, delayMs: number) => () => void;

  private tickHz: number;
  private tickMs: number;
  private queue: CatchupTickEntry<TCmd>[] = [];
  private cancelTimer: (() => void) | null = null;
  private cushionPrimed = false;
  private drainAnchorMs: number | null = null;
  private drainStepCount = 0;

  public constructor(
    jitterBufferTicks: number,
    callbacks: TickJitterBufferCallbacks<TCmd>,
    options: TickJitterBufferOptions = {},
  ) {
    this.jitterBufferTicks = Math.max(0, jitterBufferTicks);
    this.callbacks = callbacks;
    this.tickHz = validateTickHz(options.tickHz ?? DEFAULT_TICK_HZ);
    this.tickMs = tickHzToMs(this.tickHz);
    this.now = options.now ?? defaultNowMs;
    this.scheduleTimeout =
      options.scheduleTimeout ??
      ((cb, delayMs) => {
        const handle = setTimeout(cb, delayMs);
        return () => clearTimeout(handle);
      });
  }

  public getTickHz(): number {
    return this.tickHz;
  }

  public setTickHz(tickHz: number): void {
    const validated = validateTickHz(tickHz);
    if (validated === this.tickHz) {
      return;
    }
    this.tickHz = validated;
    this.tickMs = tickHzToMs(validated);
    if (this.drainAnchorMs !== null) {
      this.drainAnchorMs = this.now();
      this.drainStepCount = 1;
    }
  }

  public enqueue(
    tick: number,
    commands: readonly TCmd[],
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
    this.drainAnchorMs = null;
    this.drainStepCount = 0;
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
    this.drainAnchorMs = null;
    this.drainStepCount = 0;
    this.queue = [];
  }

  private scheduleDrain(): void {
    if (this.cancelTimer !== null || this.queue.length === 0) {
      return;
    }
    const now = this.now();
    if (this.drainAnchorMs === null) {
      this.drainAnchorMs = now;
      this.drainStepCount = 1;
    }
    const nextDeadlineMs =
      this.drainAnchorMs + (this.drainStepCount * 1000) / this.tickHz;
    const delayMs = Math.max(0, Math.ceil(nextDeadlineMs - now));

    this.cancelTimer = this.scheduleTimeout(() => {
      this.cancelTimer = null;
      if (this.callbacks.isDisposed() || this.queue.length === 0) {
        this.cushionPrimed = false;
        this.drainAnchorMs = null;
        this.drainStepCount = 0;
        return;
      }

      const wakeNow = this.now();
      const anchor = this.drainAnchorMs ?? wakeNow;
      let dueCount = 1;
      while (dueCount < this.queue.length) {
        const nextDueMs =
          anchor + ((this.drainStepCount + dueCount) * 1000) / this.tickHz;
        if (wakeNow < nextDueMs) {
          break;
        }
        dueCount++;
      }

      if (dueCount === 1) {
        const next = this.queue.shift();
        if (next !== undefined) {
          this.callbacks.onDrainSingle(next);
        }
      } else {
        const batch = this.queue.splice(0, dueCount);
        this.callbacks.onDrainBatch(batch);
      }

      this.drainStepCount += dueCount;
      if (this.queue.length > 0) {
        const upcomingDeadlineMs =
          anchor + (this.drainStepCount * 1000) / this.tickHz;
        if (wakeNow - upcomingDeadlineMs > this.tickMs * MAX_DRIFT_RESET_TICKS) {
          this.drainAnchorMs = wakeNow;
          this.drainStepCount = 1;
        }
        this.scheduleDrain();
      } else {
        this.cushionPrimed = false;
        this.drainAnchorMs = null;
        this.drainStepCount = 0;
      }
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.cancelTimer !== null) {
      const cancel = this.cancelTimer;
      this.cancelTimer = null;
      cancel();
    }
  }
}
