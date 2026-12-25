import { describe, expect, it } from 'vitest';
import { RoomMetronome } from '../room/roomMetronome.ts';

interface ScheduledTimer {
  readonly id: number;
  readonly fn: () => void;
  readonly delayMs: number;
  cancelled: boolean;
}

function createManualTimerHarness() {
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  const setTimer = (
    fn: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    timers.set(id, { id, fn, delayMs, cancelled: false });
    return id;
  };

  const clearTimer = (handle: ReturnType<typeof setTimeout>): void => {
    const entry = timers.get(Number(handle));
    if (entry !== undefined) {
      entry.cancelled = true;
      timers.delete(entry.id);
    }
  };

  const fireNext = (): ScheduledTimer | null => {
    const first = timers.values().next().value;
    if (first === undefined) return null;
    timers.delete(first.id);
    first.fn();
    return first;
  };

  return { timers, setTimer, clearTimer, fireNext };
}

describe('RoomMetronome', () => {
  it('compensates drift, caps catch-up bursts at maxStepsPerWake, and resets anchor after long stalls', () => {
    const harness = createManualTimerHarness();
    let now = 1000;
    let running = true;
    let tickCount = 0;
    const stopCalls: boolean[] = [];

    const metronome = new RoomMetronome({
      resolveTickHz: () => 20,
      shouldRun: () => running,
      onStepTick: () => {
        tickCount++;
      },
      onStop: (persistMeta) => {
        stopCalls.push(persistMeta);
      },
      nowMs: () => now,
      setTimer: harness.setTimer,
      clearTimer: harness.clearTimer,
      maxStepsPerWake: 4,
    });

    metronome.sync(true);
    expect(metronome.isActive).toBe(true);
    expect(harness.timers.size).toBe(1);

    // Normal 50ms wake -> 1 step
    now = 1050;
    harness.fireNext();
    expect(tickCount).toBe(1);
    expect(metronome.isActive).toBe(true);

    // Stall of 500ms -> capped at maxStepsPerWake (4) and anchor reset cleanly
    now = 1550;
    harness.fireNext();
    expect(tickCount).toBe(5);
    expect(metronome.isActive).toBe(true);
    const nextTimer = harness.timers.values().next().value;
    expect(nextTimer?.delayMs).toBe(50);

    // Transition to paused mid-flight -> timer clears immediately and calls onStop(true)
    running = false;
    now = 1600;
    harness.fireNext();
    expect(tickCount).toBe(5);
    expect(metronome.isActive).toBe(false);
    expect(harness.timers.size).toBe(0);
    expect(stopCalls).toEqual([true]);
  });

  it('clears active timer immediately on stop(false) and re-reads tickHz on restart()', () => {
    const harness = createManualTimerHarness();
    let now = 0;
    let hz = 20;
    const stopCalls: boolean[] = [];

    const metronome = new RoomMetronome({
      resolveTickHz: () => hz,
      shouldRun: () => true,
      onStepTick: () => {},
      onStop: (persistMeta) => {
        stopCalls.push(persistMeta);
      },
      nowMs: () => now,
      setTimer: harness.setTimer,
      clearTimer: harness.clearTimer,
    });

    metronome.start();
    expect(harness.timers.values().next().value?.delayMs).toBe(50);

    // Update hz to 30 and restart -> picks up ceil(33.33ms) = 34ms
    hz = 30;
    now = 100;
    metronome.restart(true);
    expect(metronome.isActive).toBe(true);
    expect(harness.timers.size).toBe(1);
    expect(harness.timers.values().next().value?.delayMs).toBe(34);

    // stop(false) clears timer without persisting meta
    metronome.stop(false);
    expect(metronome.isActive).toBe(false);
    expect(harness.timers.size).toBe(0);
    expect(stopCalls).toEqual([false]);
  });
});
