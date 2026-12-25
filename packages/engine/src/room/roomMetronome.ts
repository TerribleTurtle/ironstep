import { tickHzToMs } from '../sim/types.ts';

const DEFAULT_MAX_STEPS_PER_WAKE = 4 as const;

export type RoomCancelTimerFn = () => void;

export interface RoomMetronomeDeps<TTimer = unknown> {
  readonly resolveTickHz: () => number;
  readonly shouldRun: () => boolean;
  readonly onStepTick: () => void;
  readonly onStop: (persistMeta: boolean) => void;
  readonly nowMs?: () => number;
  readonly setTimer?: (fn: () => void, delayMs: number) => TTimer;
  readonly clearTimer?: (handle: TTimer) => void;
  readonly maxStepsPerWake?: number;
}

/**
 * In-memory drift-corrected tick metronome (`0` `setAlarm()` calls) that clears its
 * timer immediately on pause, lobby, desync, match-end, or empty-room transitions so
 * host runtimes hibernate or idle cleanly with zero leaked timers.
 */
export class RoomMetronome<TTimer = unknown> {
  private readonly deps: RoomMetronomeDeps<TTimer>;
  private readonly nowMs: () => number;
  private readonly scheduleTimer: (fn: () => void, delayMs: number) => RoomCancelTimerFn;
  private readonly maxStepsPerWake: number;

  private cancelActiveTimer: RoomCancelTimerFn | null = null;
  private tickHz: number;
  private tickMs: number;
  private anchorMs = 0;
  private stepCount = 0;
  private nextDeadlineMs = 0;

  public constructor(deps: RoomMetronomeDeps<TTimer>) {
    this.deps = deps;
    this.nowMs = deps.nowMs ?? (() => performance.now());
    if (deps.setTimer !== undefined && deps.clearTimer !== undefined) {
      const setFn = deps.setTimer;
      const clearFn = deps.clearTimer;
      this.scheduleTimer = (fn, ms) => {
        const handle = setFn(fn, ms);
        return () => clearFn(handle);
      };
    } else {
      this.scheduleTimer = (fn, ms) => {
        const handle = setTimeout(fn, ms);
        return () => clearTimeout(handle);
      };
    }
    this.maxStepsPerWake = deps.maxStepsPerWake ?? DEFAULT_MAX_STEPS_PER_WAKE;
    this.tickHz = deps.resolveTickHz();
    this.tickMs = tickHzToMs(this.tickHz);
  }

  public get isActive(): boolean {
    return this.cancelActiveTimer !== null;
  }

  public sync(shouldRun: boolean, persistMetaOnStop = true): void {
    if (shouldRun) {
      this.start();
    } else {
      this.stop(persistMetaOnStop);
    }
  }

  public start(): void {
    if (this.cancelActiveTimer !== null) {
      return;
    }
    this.tickHz = this.deps.resolveTickHz();
    this.tickMs = tickHzToMs(this.tickHz);
    this.anchorMs = this.nowMs();
    this.stepCount = 1;
    this.nextDeadlineMs = this.anchorMs + 1000 / this.tickHz;
    this.scheduleNextWake(Math.max(1, Math.ceil(this.tickMs)));
  }

  public clearTimer(): void {
    if (this.cancelActiveTimer !== null) {
      const cancel = this.cancelActiveTimer;
      this.cancelActiveTimer = null;
      cancel();
    }
  }

  public stop(persistMeta: boolean): void {
    this.clearTimer();
    this.deps.onStop(persistMeta);
  }

  public restart(shouldRun: boolean, persistMetaOnStop = true): void {
    this.clearTimer();
    this.sync(shouldRun, persistMetaOnStop);
  }

  private scheduleNextWake(delayMs: number): void {
    const maxStepsPerWake = this.maxStepsPerWake;
    this.cancelActiveTimer = this.scheduleTimer(() => {
      this.cancelActiveTimer = null;
      if (!this.deps.shouldRun()) {
        this.stop(true);
        return;
      }

      const wakeNow = this.nowMs();
      let steps = 0;
      do {
        this.deps.onStepTick();
        this.stepCount++;
        this.nextDeadlineMs =
          this.anchorMs + (this.stepCount * 1000) / this.tickHz;
        steps++;
      } while (
        this.deps.shouldRun() &&
        steps < maxStepsPerWake &&
        wakeNow >= this.nextDeadlineMs
      );

      if (!this.deps.shouldRun()) {
        this.stop(true);
        return;
      }

      const now = this.nowMs();
      if (now - this.nextDeadlineMs > this.tickMs * maxStepsPerWake) {
        this.anchorMs = now;
        this.stepCount = 1;
        this.nextDeadlineMs = now + 1000 / this.tickHz;
      }
      const nextDelay = Math.max(1, Math.ceil(this.nextDeadlineMs - now));
      this.scheduleNextWake(nextDelay);
    }, delayMs);
  }
}
