import { tickHzToMs } from '../sim/types.ts';

const DEFAULT_MAX_STEPS_PER_WAKE = 4 as const;

export interface RoomMetronomeDeps {
  readonly resolveTickHz: () => number;
  readonly shouldRun: () => boolean;
  readonly onStepTick: () => void;
  readonly onStop: (persistMeta: boolean) => void;
  readonly nowMs?: () => number;
  readonly setTimer?: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  readonly maxStepsPerWake?: number;
}

/**
 * In-memory drift-corrected tick metronome (`0` `setAlarm()` calls) that clears its
 * timer immediately on pause, lobby, desync, match-end, or empty-room transitions so
 * Cloudflare Durable Objects hibernate cleanly at `0 GB-s`.
 */
export class RoomMetronome {
  private readonly deps: RoomMetronomeDeps;
  private readonly nowMs: () => number;
  private readonly setTimer: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (
    handle: ReturnType<typeof setTimeout>,
  ) => void;
  private readonly maxStepsPerWake: number;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private tickHz: number;
  private tickMs: number;
  private anchorMs = 0;
  private stepCount = 0;
  private nextDeadlineMs = 0;

  public constructor(deps: RoomMetronomeDeps) {
    this.deps = deps;
    this.nowMs = deps.nowMs ?? (() => performance.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = deps.clearTimer ?? ((handle) => clearTimeout(handle));
    this.maxStepsPerWake = deps.maxStepsPerWake ?? DEFAULT_MAX_STEPS_PER_WAKE;
    this.tickHz = deps.resolveTickHz();
    this.tickMs = tickHzToMs(this.tickHz);
  }

  public get isActive(): boolean {
    return this.timer !== null;
  }

  public sync(shouldRun: boolean): void {
    if (shouldRun) {
      this.start();
    } else {
      this.stop(true);
    }
  }

  public start(): void {
    if (this.timer !== null) {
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
    if (this.timer !== null) {
      this.clearTimerFn(this.timer);
      this.timer = null;
    }
  }

  public stop(persistMeta: boolean): void {
    this.clearTimer();
    this.deps.onStop(persistMeta);
  }

  public restart(shouldRun: boolean): void {
    this.clearTimer();
    this.sync(shouldRun);
  }

  private scheduleNextWake(delayMs: number): void {
    const maxStepsPerWake = this.maxStepsPerWake;
    this.timer = this.setTimer(() => {
      this.timer = null;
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
