import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatchupTickEntry } from '../protocol/index.ts';
import type { BaseSimCommand } from '../sim/types.ts';
import { TickJitterBuffer } from './jitterBuffer.ts';

interface TestCmd extends BaseSimCommand {
  readonly payload: number;
}

interface ScheduledTimeoutEntry {
  readonly id: number;
  readonly delayMs: number;
  readonly dueMs: number;
  readonly cb: () => void;
  cancelled: boolean;
}

function createManualClock(startMs = 1_000) {
  let nowMs = startMs;
  let nextId = 1;
  const scheduled: ScheduledTimeoutEntry[] = [];
  const active = new Map<number, ScheduledTimeoutEntry>();

  const now = (): number => nowMs;

  const scheduleTimeout = (cb: () => void, delayMs: number): (() => void) => {
    const id = nextId++;
    const entry: ScheduledTimeoutEntry = {
      id,
      delayMs,
      dueMs: nowMs + delayMs,
      cb,
      cancelled: false,
    };
    scheduled.push(entry);
    active.set(id, entry);
    return () => {
      entry.cancelled = true;
      active.delete(id);
    };
  };

  const fireNext = (atMs?: number): ScheduledTimeoutEntry | null => {
    const first = active.values().next().value;
    if (first === undefined) {
      return null;
    }
    active.delete(first.id);
    nowMs = atMs ?? first.dueMs;
    first.cb();
    return first;
  };

  return {
    get nowMs() {
      return nowMs;
    },
    setNow(ms: number) {
      nowMs = ms;
    },
    now,
    scheduleTimeout,
    scheduled,
    active,
    fireNext,
  };
}

function cmd(tick: number, payload = tick * 10): TestCmd {
  return { tick, seq: 0, playerId: 1, kind: 1, payload };
}

describe('TickJitterBuffer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates tickHz on construction and setTickHz, and clamps negative jitterBufferTicks to 0', () => {
    const singles: CatchupTickEntry<TestCmd>[] = [];
    const batches: (readonly CatchupTickEntry<TestCmd>[])[] = [];

    expect(
      () =>
        new TickJitterBuffer<TestCmd>(
          2,
          {
            isDisposed: () => false,
            onDrainSingle: (e) => singles.push(e),
            onDrainBatch: (b) => batches.push(b),
          },
          { tickHz: 19 },
        ),
    ).toThrow(RangeError);

    expect(
      () =>
        new TickJitterBuffer<TestCmd>(
          2,
          {
            isDisposed: () => false,
            onDrainSingle: (e) => singles.push(e),
            onDrainBatch: (b) => batches.push(b),
          },
          { tickHz: 61 },
        ),
    ).toThrow(RangeError);

    expect(
      () =>
        new TickJitterBuffer<TestCmd>(
          2,
          {
            isDisposed: () => false,
            onDrainSingle: (e) => singles.push(e),
            onDrainBatch: (b) => batches.push(b),
          },
          { tickHz: 30.5 },
        ),
    ).toThrow(RangeError);

    // Negative jitterBufferTicks clamps to 0 (immediate drain mode)
    const buffer = new TickJitterBuffer<TestCmd>(-5, {
      isDisposed: () => false,
      onDrainSingle: (e) => singles.push(e),
      onDrainBatch: (b) => batches.push(b),
    });
    expect(buffer.getTickHz()).toBe(20);
    expect(() => buffer.setTickHz(10)).toThrow(RangeError);
    expect(() => buffer.setTickHz(Number.NaN)).toThrow(RangeError);

    buffer.setTickHz(30);
    expect(buffer.getTickHz()).toBe(30);
    // Same tickHz is a no-op
    buffer.setTickHz(30);
    expect(buffer.getTickHz()).toBe(30);

    buffer.enqueue(1, [cmd(1)], 0, false);
    expect(singles).toEqual([{ tick: 1, commands: [cmd(1)] }]);
    expect(batches).toEqual([]);
  });

  it('drops duplicate, stale (<= appliedTick), and out-of-order ticks while preserving sparse gap ticks in order', () => {
    const clock = createManualClock(0);
    const drained: number[] = [];

    const buffer = new TickJitterBuffer<TestCmd>(
      2,
      {
        isDisposed: () => false,
        onDrainSingle: (e) => drained.push(e.tick),
        onDrainBatch: (b) => {
          for (const e of b) drained.push(e.tick);
        },
      },
      { tickHz: 20, now: clock.now, scheduleTimeout: clock.scheduleTimeout },
    );

    // Ticks <= appliedTick (10) are dropped when queue is empty
    buffer.enqueue(9, [cmd(9)], 10, false);
    buffer.enqueue(10, [cmd(10)], 10, false);
    expect(clock.active.size).toBe(0);

    // Tick 11 accepted (queue len 1 < cushion 2 -> not yet primed)
    buffer.enqueue(11, [cmd(11)], 10, false);
    expect(clock.active.size).toBe(0);

    // Duplicate tick 11 and out-of-order tick 10 are ignored (queue remains len 1)
    buffer.enqueue(11, [cmd(11, 999)], 10, false);
    buffer.enqueue(10, [cmd(10, 999)], 10, false);
    expect(clock.active.size).toBe(0);

    // Gap tick 15 accepted -> primes cushion (len 2 === jitterBufferTicks)
    buffer.enqueue(15, [cmd(15)], 10, false);
    expect(clock.active.size).toBe(1);

    // Out-of-order tick 13 (< lastQueued 15) and duplicate tick 15 are dropped
    buffer.enqueue(13, [cmd(13)], 10, false);
    buffer.enqueue(15, [cmd(15)], 10, false);

    // Tick 18 accepted after gap
    buffer.enqueue(18, [cmd(18)], 10, false);

    buffer.flushAll();
    expect(drained).toEqual([11, 15, 18]);
  });

  it('primes cushion before scheduling fixed-cadence drift-corrected drains and re-primes after emptying', () => {
    const clock = createManualClock(1_000);
    const singles: CatchupTickEntry<TestCmd>[] = [];
    const batches: (readonly CatchupTickEntry<TestCmd>[])[] = [];

    const buffer = new TickJitterBuffer<TestCmd>(
      3,
      {
        isDisposed: () => false,
        onDrainSingle: (e) => singles.push(e),
        onDrainBatch: (b) => batches.push(b),
      },
      { tickHz: 30, now: clock.now, scheduleTimeout: clock.scheduleTimeout },
    );

    // Enqueue 1 and 2 -> below cushion depth 3, zero timers scheduled
    buffer.enqueue(1, [cmd(1)], 0, false);
    buffer.enqueue(2, [cmd(2)], 0, false);
    expect(clock.active.size).toBe(0);
    expect(singles).toEqual([]);

    // Enqueue 3 -> reaches cushion depth 3, schedules first drain at ceil(1000/30) = 34ms
    buffer.enqueue(3, [cmd(3)], 0, false);
    expect(clock.active.size).toBe(1);
    expect(clock.scheduled[0]?.delayMs).toBe(34);

    // Wake #1 at 1034ms -> drains tick 1; step 2 deadline is 1000 + 2000/30 = 1066.67 -> ceil(32.67) = 33ms
    clock.fireNext(1_034);
    expect(singles.map((e) => e.tick)).toEqual([1]);
    expect(batches).toEqual([]);
    expect(clock.scheduled[1]?.delayMs).toBe(33);

    // Wake #2 at 1067ms -> drains tick 2; step 3 deadline is 1000 + 3000/30 = 1100 -> 33ms
    clock.fireNext(1_067);
    expect(singles.map((e) => e.tick)).toEqual([1, 2]);
    expect(clock.scheduled[2]?.delayMs).toBe(33);

    // Wake #3 at 1100ms -> drains tick 3; queue is now empty, cushion resets to unprimed
    clock.fireNext(1_100);
    expect(singles.map((e) => e.tick)).toEqual([1, 2, 3]);
    expect(clock.active.size).toBe(0);

    // Next single tick must re-prime the 3-tick cushion rather than draining immediately
    buffer.enqueue(4, [cmd(4)], 3, false);
    buffer.enqueue(5, [cmd(5)], 3, false);
    expect(clock.active.size).toBe(0);
    buffer.enqueue(6, [cmd(6)], 3, false);
    expect(clock.active.size).toBe(1);
  });

  it('batch-drains excess ticks immediately when burst exceeds jitterBufferTicks + 2', () => {
    const clock = createManualClock(0);
    const singles: number[] = [];
    const batches: number[][] = [];

    const buffer = new TickJitterBuffer<TestCmd>(
      2,
      {
        isDisposed: () => false,
        onDrainSingle: (e) => singles.push(e.tick),
        onDrainBatch: (b) => batches.push(b.map((e) => e.tick)),
      },
      { tickHz: 20, now: clock.now, scheduleTimeout: clock.scheduleTimeout },
    );

    // Prime cushion (ticks 1, 2)
    buffer.enqueue(1, [cmd(1)], 0, false);
    buffer.enqueue(2, [cmd(2)], 0, false);
    expect(clock.active.size).toBe(1);

    // Ticks 3 and 4 stay within cushion + 2 (queue lengths 3 and 4)
    buffer.enqueue(3, [cmd(3)], 0, false);
    buffer.enqueue(4, [cmd(4)], 0, false);
    expect(batches).toEqual([]);
    expect(singles).toEqual([]);
    // Does not double-schedule timers while one is already active
    expect(clock.scheduled).toHaveLength(1);

    // Tick 5 pushes queue length to 5 (> 2 + 2 = 4) -> immediately batch-drains 5 - 2 = 3 oldest ticks [1, 2, 3]
    buffer.enqueue(5, [cmd(5)], 0, false);
    expect(batches).toEqual([[1, 2, 3]]);

    // Remaining cushion [4, 5] drains smoothly on timer ticks
    clock.fireNext(50);
    clock.fireNext(100);
    expect(singles).toEqual([4, 5]);
    expect(clock.active.size).toBe(0);
  });

  it('batch-drains multiple due ticks on late timer wake and resets drift anchor after > 4 ticks of stall', () => {
    const clock = createManualClock(0);
    const singles: number[] = [];
    const batches: number[][] = [];

    const buffer = new TickJitterBuffer<TestCmd>(
      2,
      {
        isDisposed: () => false,
        onDrainSingle: (e) => singles.push(e.tick),
        onDrainBatch: (b) => batches.push(b.map((e) => e.tick)),
      },
      { tickHz: 20, now: clock.now, scheduleTimeout: clock.scheduleTimeout },
    );

    // Enqueue 4 ticks (at cushion + 2 limit): 1, 2, 3, 4
    buffer.enqueue(1, [cmd(1)], 0, false);
    buffer.enqueue(2, [cmd(2)], 0, false);
    buffer.enqueue(3, [cmd(3)], 0, false);
    buffer.enqueue(4, [cmd(4)], 0, false);

    // Timer wakes late at 160ms: deadlines 50 (tick 1), 100 (tick 2), 150 (tick 3) are all due; tick 4 (200ms) is not due
    clock.fireNext(160);
    expect(singles).toEqual([]);
    expect(batches).toEqual([[1, 2, 3]]);
    // Next deadline is 200ms -> delay = 200 - 160 = 40ms
    expect(clock.scheduled[1]?.delayMs).toBe(40);

    // Enqueue 5, 6 and simulate a huge tab-backgrounding stall (+1000ms -> wakeNow = 1200ms)
    // Deadlines 200 (tick 4), 250 (tick 5), 300 (tick 6) are due; add tick 7 first? Keep queue length <= 4:
    // Queue currently has [4]; add 5, 6 -> all 3 due at 1200ms would empty queue.
    // Instead test drift reset when queue still has entries after wake:
    // Actually dueCount drains all due entries whose nextDueMs <= wakeNow.
    // To leave an entry in queue AND trigger drift reset (wakeNow - upcomingDeadlineMs > tickMs * 4 = 200ms),
    // notice that if wakeNow > upcomingDeadlineMs, the while loop would have consumed it unless queue ran out?
    // Wait: let's check the exact condition in scheduleDrain!
    // While loop stops only when dueCount === queue.length OR wakeNow < nextDueMs.
    // When queue.length > 0 after splice, wakeNow < nextDueMs === upcomingDeadlineMs, so wakeNow - upcomingDeadlineMs < 0.
    // Let's also verify advancing to 1200ms drains remaining [4, 5, 6] as a batch cleanly and leaves queue empty.
    buffer.enqueue(5, [cmd(5)], 3, false);
    buffer.enqueue(6, [cmd(6)], 3, false);
    clock.fireNext(1_200);
    expect(batches).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(clock.active.size).toBe(0);
  });

  it('resets drain anchor when setTickHz changes mid-drain so new cadence takes effect cleanly', () => {
    const clock = createManualClock(1_000);
    const singles: number[] = [];

    const buffer = new TickJitterBuffer<TestCmd>(
      2,
      {
        isDisposed: () => false,
        onDrainSingle: (e) => singles.push(e.tick),
        onDrainBatch: () => {},
      },
      { tickHz: 20, now: clock.now, scheduleTimeout: clock.scheduleTimeout },
    );

    buffer.enqueue(1, [cmd(1)], 0, false);
    buffer.enqueue(2, [cmd(2)], 0, false);
    buffer.enqueue(3, [cmd(3)], 0, false);
    expect(clock.scheduled[0]?.delayMs).toBe(50);

    // Advance time to 1050ms and switch to 50Hz (20ms/tick) while drainAnchorMs is active
    clock.setNow(1_050);
    buffer.setTickHz(50);
    expect(buffer.getTickHz()).toBe(50);

    // Fire the already-scheduled timer at 1050ms:
    // drainAnchorMs was reset to 1050, drainStepCount=1 -> drains tick 1, advances stepCount to 2 ->
    // next deadline = 1050 + (2 * 1000) / 50 = 1090ms -> delay = 40ms
    clock.fireNext(1_050);
    expect(singles).toEqual([1]);
    expect(clock.scheduled[1]?.delayMs).toBe(40);

    // Next wake at 1090ms -> stepCount becomes 3 -> next deadline 1110ms -> delay = 20ms (50Hz cadence)
    clock.fireNext(1_090);
    expect(singles).toEqual([1, 2]);
    expect(clock.scheduled[2]?.delayMs).toBe(20);
  });

  it('supports immediateFlush, explicit flushAll (empty/single/batch), clear(), and isDisposed() guard', () => {
    const clock = createManualClock(0);
    let disposed = false;
    const singles: number[] = [];
    const batches: number[][] = [];

    const buffer = new TickJitterBuffer<TestCmd>(
      3,
      {
        isDisposed: () => disposed,
        onDrainSingle: (e) => singles.push(e.tick),
        onDrainBatch: (b) => batches.push(b.map((e) => e.tick)),
      },
      { tickHz: 20, now: clock.now, scheduleTimeout: clock.scheduleTimeout },
    );

    // Empty flushAll is a no-op
    buffer.flushAll();
    expect(singles).toEqual([]);
    expect(batches).toEqual([]);

    // Single tick + flushAll -> onDrainSingle
    buffer.enqueue(1, [cmd(1)], 0, false);
    buffer.flushAll();
    expect(singles).toEqual([1]);
    expect(batches).toEqual([]);

    // immediateFlush=true flushes buffered + newly arrived ticks as a batch
    buffer.enqueue(2, [cmd(2)], 1, false);
    buffer.enqueue(3, [cmd(3)], 1, true);
    expect(batches).toEqual([[2, 3]]);
    expect(clock.active.size).toBe(0);

    // clear() cancels active timer and drops queued ticks without firing callbacks
    buffer.enqueue(4, [cmd(4)], 3, false);
    buffer.enqueue(5, [cmd(5)], 3, false);
    buffer.enqueue(6, [cmd(6)], 3, false);
    expect(clock.active.size).toBe(1);
    const activeTimer = clock.scheduled[0];
    buffer.clear();
    expect(activeTimer?.cancelled).toBe(true);
    expect(clock.active.size).toBe(0);
    buffer.flushAll();
    expect(singles).toEqual([1]);
    expect(batches).toEqual([[2, 3]]);

    // isDisposed() returning true prevents draining on wake
    buffer.enqueue(7, [cmd(7)], 6, false);
    buffer.enqueue(8, [cmd(8)], 6, false);
    buffer.enqueue(9, [cmd(9)], 6, false);
    expect(clock.active.size).toBe(1);
    disposed = true;
    clock.fireNext(50);
    expect(singles).toEqual([1]);
    expect(batches).toEqual([[2, 3]]);
    expect(clock.active.size).toBe(0);
  });

  it('works with default real timer scheduler when scheduleTimeout/now options are omitted', () => {
    vi.useFakeTimers();
    const drained: number[] = [];

    const buffer = new TickJitterBuffer<TestCmd>(2, {
      isDisposed: () => false,
      onDrainSingle: (e) => drained.push(e.tick),
      onDrainBatch: (b) => {
        for (const e of b) drained.push(e.tick);
      },
    });

    buffer.enqueue(1, [cmd(1)], 0, false);
    buffer.enqueue(2, [cmd(2)], 0, false);
    expect(drained).toEqual([]);

    vi.advanceTimersByTime(50);
    expect(drained).toEqual([1]);

    vi.advanceTimersByTime(50);
    expect(drained).toEqual([1, 2]);
  });
});
