/**
 * Pure tick-pacing policy consumed by `WorkerRuntime` while the runtime itself
 * owns the `RuntimeScheduler` timer port (preserving `DirectSimHost` re-entrancy
 * barriers and virtual-clock test suites with zero hot-path allocations).
 */
export interface TickClockPolicy {
  /**
   * Reset pacing state when a self-timed loop starts or resumes.
   * Returns the initial timer delay in milliseconds, or `null` if the policy
   * never schedules automatic timer wakes (e.g. `ManualTickClockPolicy`).
   */
  reset(nowMs: number, tickHz: number, rateMultiplier: number): number | null;

  /**
   * Adjust pacing rate while running (e.g. rollback clock dilation).
   * Returns the rescheduled timer delay in milliseconds, or `null` if no timer
   * should be scheduled.
   */
  setRateMultiplier(
    nowMs: number,
    tickHz: number,
    oldRateMultiplier: number,
    newRateMultiplier: number,
  ): number | null;

  /**
   * Return the number of simulation steps due at `nowMs`, clamped to `maxStepsPerPump`.
   */
  computeDueSteps(
    nowMs: number,
    tickHz: number,
    rateMultiplier: number,
    maxStepsPerPump: number,
  ): number;

  /**
   * Advance pacing state by one completed simulation step.
   */
  onStepExecuted(tickHz: number, rateMultiplier: number): void;

  /**
   * Re-anchor pacing state when a speculative step was held (e.g. rollback window full).
   */
  onStepHeld(nowMs: number, tickHz: number, rateMultiplier: number): void;

  /**
   * Clamp accumulated drift after long host sleep/suspension relative to `afterNowMs`.
   */
  clampDrift(
    afterNowMs: number,
    tickHz: number,
    rateMultiplier: number,
    maxStepsPerPump: number,
  ): void;

  /**
   * Compute the next timer delay in milliseconds relative to `nowMs`, or `null`
   * if no automatic timer wake should be scheduled.
   */
  nextDelayMs(nowMs: number): number | null;
}

/**
 * Default drift-corrected fixed-rate tick clock policy with cumulative anchor
 * deadlines, proportional clock-dilation scaling, and long-sleep drift clamping.
 */
export class FixedRateTickClockPolicy implements TickClockPolicy {
  private loopAnchorMs = 0;
  private loopStepCount = 0;
  private nextTickDeadlineMs = 0;

  public reset(nowMs: number, tickHz: number, rateMultiplier: number): number {
    const effectiveTickMs = 1000 / (tickHz * rateMultiplier);
    this.loopAnchorMs = nowMs;
    this.loopStepCount = 1;
    this.nextTickDeadlineMs = nowMs + effectiveTickMs;
    return effectiveTickMs;
  }

  public setRateMultiplier(
    nowMs: number,
    tickHz: number,
    oldRateMultiplier: number,
    newRateMultiplier: number,
  ): number {
    const remainingMs = Math.max(0, this.nextTickDeadlineMs - nowMs);
    const scaledRemaining = remainingMs * (oldRateMultiplier / newRateMultiplier);
    const effectiveTickMs = 1000 / (tickHz * newRateMultiplier);
    this.loopAnchorMs = nowMs + scaledRemaining - effectiveTickMs;
    this.loopStepCount = 1;
    this.nextTickDeadlineMs = nowMs + scaledRemaining;
    return scaledRemaining;
  }

  public computeDueSteps(
    nowMs: number,
    tickHz: number,
    rateMultiplier: number,
    maxStepsPerPump: number,
  ): number {
    const effectiveHz = tickHz * rateMultiplier;
    let due = 0;
    let stepCount = this.loopStepCount;
    let deadline = this.nextTickDeadlineMs;
    while (due < maxStepsPerPump && nowMs >= deadline) {
      due += 1;
      stepCount += 1;
      deadline = this.loopAnchorMs + (stepCount * 1000) / effectiveHz;
    }
    return due;
  }

  public onStepExecuted(tickHz: number, rateMultiplier: number): void {
    const effectiveHz = tickHz * rateMultiplier;
    this.loopStepCount += 1;
    this.nextTickDeadlineMs =
      this.loopAnchorMs + (this.loopStepCount * 1000) / effectiveHz;
  }

  public onStepHeld(nowMs: number, tickHz: number, rateMultiplier: number): void {
    const effectiveTickMs = 1000 / (tickHz * rateMultiplier);
    this.loopAnchorMs = nowMs;
    this.loopStepCount = 1;
    this.nextTickDeadlineMs = nowMs + effectiveTickMs;
  }

  public clampDrift(
    afterNowMs: number,
    tickHz: number,
    rateMultiplier: number,
    maxStepsPerPump: number,
  ): void {
    const effectiveTickMs = 1000 / (tickHz * rateMultiplier);
    if (afterNowMs - this.nextTickDeadlineMs > effectiveTickMs * maxStepsPerPump) {
      this.loopAnchorMs = afterNowMs;
      this.loopStepCount = 1;
      this.nextTickDeadlineMs = afterNowMs + effectiveTickMs;
    }
  }

  public nextDelayMs(nowMs: number): number {
    return Math.max(0, this.nextTickDeadlineMs - nowMs);
  }
}

/**
 * Pure manual tick clock policy that never schedules automatic background timers,
 * allowing deterministic headless or externally stepped hosts to drive ticks
 * strictly via explicit `stepOnce()` or remote tick calls.
 */
export class ManualTickClockPolicy implements TickClockPolicy {
  public reset(
    _nowMs: number,
    _tickHz: number,
    _rateMultiplier: number,
  ): null {
    return null;
  }

  public setRateMultiplier(
    _nowMs: number,
    _tickHz: number,
    _oldRateMultiplier: number,
    _newRateMultiplier: number,
  ): null {
    return null;
  }

  public computeDueSteps(
    _nowMs: number,
    _tickHz: number,
    _rateMultiplier: number,
    _maxStepsPerPump: number,
  ): number {
    return 0;
  }

  public onStepExecuted(_tickHz: number, _rateMultiplier: number): void {}

  public onStepHeld(
    _nowMs: number,
    _tickHz: number,
    _rateMultiplier: number,
  ): void {}

  public clampDrift(
    _afterNowMs: number,
    _tickHz: number,
    _rateMultiplier: number,
    _maxStepsPerPump: number,
  ): void {}

  public nextDelayMs(_nowMs: number): null {
    return null;
  }
}
