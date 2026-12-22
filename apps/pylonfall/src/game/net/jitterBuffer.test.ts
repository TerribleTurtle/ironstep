import { describe, expect, it } from 'vitest';
import { TickJitterBuffer } from '@terribleturtles/ironstep/net';
import type { SwarmCommand } from '../sim/config.ts';
import type { CatchupTickEntry } from './protocol.ts';

class ManualTimeoutClock {
  public nowMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { readonly dueMs: number; readonly cb: () => void }>();

  public readonly scheduleTimeout = (cb: () => void, delayMs: number): (() => void) => {
    const id = this.nextId++;
    this.timers.set(id, { dueMs: this.nowMs + Math.max(0, delayMs), cb });
    return () => {
      this.timers.delete(id);
    };
  };

  public advanceMs(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let chosenId: number | null = null;
      let earliest = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.dueMs <= target && entry.dueMs < earliest) {
          earliest = entry.dueMs;
          chosenId = id;
        }
      }
      if (chosenId === null) {
        this.nowMs = target;
        return;
      }
      const entry = this.timers.get(chosenId);
      this.timers.delete(chosenId);
      this.nowMs = earliest;
      entry?.cb();
    }
  }

  /** Jump clock past multiple deadlines and fire any single pending callback late. */
  public fireLateByMs(ms: number): void {
    this.nowMs += ms;
    const first = this.timers.entries().next().value;
    if (first !== undefined) {
      const [id, entry] = first;
      this.timers.delete(id);
      entry.cb();
    }
  }
}

describe('TickJitterBuffer drift-corrected 20-60 Hz drain', () => {
  it('drains 60 ticks over 1,000 ms at 60 Hz without cumulative drift', () => {
    const clock = new ManualTimeoutClock();
    const drained: number[] = [];

    const buffer = new TickJitterBuffer<SwarmCommand>(
      2,
      {
        isDisposed: () => false,
        onDrainSingle: (entry: CatchupTickEntry) => {
          drained.push(entry.tick);
        },
        onDrainBatch: (entries: readonly CatchupTickEntry[]) => {
          for (const e of entries) drained.push(e.tick);
        },
      },
      {
        tickHz: 60,
        now: () => clock.nowMs,
        scheduleTimeout: clock.scheduleTimeout,
      },
    );

    expect(buffer.getTickHz()).toBe(60);

    // Feed 62 ticks at steady 60 Hz spacing (cushion=2 keeps 2 ticks buffered)
    buffer.enqueue(1, [], 0, false);
    buffer.enqueue(2, [], 0, false);
    expect(drained).toEqual([]);

    for (let tick = 3; tick <= 62; tick++) {
      const nextTargetMs = ((tick - 2) * 1000) / 60;
      const stepMs = Math.max(0, nextTargetMs - clock.nowMs);
      clock.advanceMs(stepMs);
      buffer.enqueue(tick, [], drained[drained.length - 1] ?? 0, false);
    }

    expect(drained.length).toBe(60);
    expect(drained[0]).toBe(1);
    expect(drained[59]).toBe(60);
    buffer.clear();
  });

  it('batch-drains multiple due ticks when a timer wakes late at 60 Hz', () => {
    const clock = new ManualTimeoutClock();
    const batches: number[][] = [];

    const buffer = new TickJitterBuffer<SwarmCommand>(
      3,
      {
        isDisposed: () => false,
        onDrainSingle: (entry: CatchupTickEntry) => {
          batches.push([entry.tick]);
        },
        onDrainBatch: (entries: readonly CatchupTickEntry[]) => {
          batches.push(entries.map((e) => e.tick));
        },
      },
      {
        tickHz: 60,
        now: () => clock.nowMs,
        scheduleTimeout: clock.scheduleTimeout,
      },
    );

    buffer.enqueue(1, [], 0, false);
    buffer.enqueue(2, [], 0, false);
    buffer.enqueue(3, [], 0, false);

    // Wake 50 ms late (= 3 full 60 Hz ticks) -> must catch up all 3 queued ticks cleanly
    clock.fireLateByMs(50);
    expect(batches).toEqual([[1, 2, 3]]);
    buffer.clear();
  });
});
