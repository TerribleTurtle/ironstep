import {
  DEFAULT_BUDGET_SNAPSHOT_BYTES,
  DEFAULT_BUDGET_STEP_RATIO,
  DEFAULT_TICK_HZ,
} from '../sim/types.ts';
import type {
  DevBudgetAdvisorCallback,
  DevBudgetAdvisorConfig,
  DevBudgetWarning,
} from '../sim/types.ts';

export interface RuntimeBudgetAdvisorOptions {
  readonly runtimeConfig: DevBudgetAdvisorConfig | undefined;
  readonly onBudgetWarning: DevBudgetAdvisorCallback | undefined;
  readonly postWarningToHost: (warning: DevBudgetWarning) => void;
}

export interface SessionInitBudgetInput {
  readonly hasSerializeInto: boolean;
  readonly declaredMaxSnapshotBytes?: number | undefined;
  readonly initialSnapshotBytes: number;
  readonly tick: number;
}

/**
 * Opt-in dev budget advisor state machine extracted from `WorkerRuntime`.
 * Remains strictly zero-cost when neither host nor runtime advisor hooks are configured.
 */
export class RuntimeBudgetAdvisor {
  private readonly runtimeConfig: DevBudgetAdvisorConfig | undefined;
  private readonly onBudgetWarning: DevBudgetAdvisorCallback | undefined;
  private readonly postWarningToHost: (warning: DevBudgetWarning) => void;

  private active = false;
  private hostActive = false;
  private stepRatio: number = DEFAULT_BUDGET_STEP_RATIO;
  private maxSnapshotBytes: number = DEFAULT_BUDGET_SNAPSHOT_BYTES;
  private stepCooldownTicks: number = DEFAULT_TICK_HZ;
  private lastStepWarnTick = -1;
  private warnedMissingSerializeInto = false;
  private lastWarnedSnapshotBytes = 0;
  private lastWarnedRingByteEvictions = 0;

  public constructor(options: RuntimeBudgetAdvisorOptions) {
    this.runtimeConfig = options.runtimeConfig;
    this.onBudgetWarning = options.onBudgetWarning;
    this.postWarningToHost = options.postWarningToHost;
  }

  public isActive(): boolean {
    return this.active;
  }

  public configure(
    hostConfig: DevBudgetAdvisorConfig | true | undefined,
    tickHz: number,
  ): void {
    this.hostActive = hostConfig !== undefined;
    this.active = this.hostActive || this.onBudgetWarning !== undefined;
    this.lastStepWarnTick = -1;
    this.warnedMissingSerializeInto = false;
    this.lastWarnedSnapshotBytes = 0;
    this.lastWarnedRingByteEvictions = 0;
    if (!this.active) {
      return;
    }
    const merged: DevBudgetAdvisorConfig = {
      ...(this.runtimeConfig ?? {}),
      ...(hostConfig !== undefined && hostConfig !== true ? hostConfig : {}),
    };
    const rawRatio = merged.stepBudgetRatio;
    this.stepRatio =
      rawRatio !== undefined &&
      Number.isFinite(rawRatio) &&
      rawRatio > 0 &&
      rawRatio <= 1
        ? rawRatio
        : DEFAULT_BUDGET_STEP_RATIO;
    const rawMaxBytes = merged.maxSnapshotBytes;
    this.maxSnapshotBytes =
      rawMaxBytes !== undefined &&
      Number.isFinite(rawMaxBytes) &&
      rawMaxBytes >= 1
        ? Math.trunc(rawMaxBytes)
        : DEFAULT_BUDGET_SNAPSHOT_BYTES;
    const rawCooldown = merged.stepWarningCooldownTicks;
    this.stepCooldownTicks =
      rawCooldown !== undefined &&
      Number.isFinite(rawCooldown) &&
      rawCooldown >= 0
        ? Math.trunc(rawCooldown)
        : tickHz;
  }

  public resetStepCooldown(): void {
    this.lastStepWarnTick = -1;
  }

  public checkSessionOnInit(input: SessionInitBudgetInput): void {
    if (!this.active) {
      return;
    }
    if (!this.warnedMissingSerializeInto && !input.hasSerializeInto) {
      this.warnedMissingSerializeInto = true;
      this.emitWarning({
        code: 'missing_serialize_into',
        severity: 'warn',
        message:
          'SimModule does not implement serializeInto(); rollback and timeline snapshots will allocate per tick.',
        measured: 0,
        threshold: 1,
        tick: input.tick,
      });
    }
    const declaredMax = input.declaredMaxSnapshotBytes;
    const observedBytes =
      declaredMax !== undefined && Number.isFinite(declaredMax)
        ? Math.max(input.initialSnapshotBytes, Math.trunc(declaredMax))
        : input.initialSnapshotBytes;
    this.checkSnapshotSize(observedBytes, input.tick);
  }

  public checkSnapshotSize(byteLength: number, tick: number): void {
    if (!this.active || byteLength <= this.maxSnapshotBytes) {
      return;
    }
    if (
      this.lastWarnedSnapshotBytes > 0 &&
      byteLength < Math.ceil(this.lastWarnedSnapshotBytes * 1.25)
    ) {
      return;
    }
    this.lastWarnedSnapshotBytes = byteLength;
    this.emitWarning({
      code: 'snapshot_oversized',
      severity: 'warn',
      message: `Snapshot size ${byteLength} B exceeds ${this.maxSnapshotBytes} B budget; consider compacting SoA state or enabling compression.`,
      measured: byteLength,
      threshold: this.maxSnapshotBytes,
      tick,
    });
  }

  public checkSnapshotRingBudget(
    totalSnapshotBytes: number,
    maxTotalSnapshotBytes: number,
    byteEvictionCount: number,
    tick: number,
  ): void {
    if (!this.active || byteEvictionCount <= this.lastWarnedRingByteEvictions) {
      return;
    }
    if (
      this.lastWarnedRingByteEvictions > 0 &&
      byteEvictionCount < this.lastWarnedRingByteEvictions * 2
    ) {
      return;
    }
    this.lastWarnedRingByteEvictions = byteEvictionCount;
    this.emitWarning({
      code: 'snapshot_ring_budget_evicted',
      severity: 'warn',
      message: `Timeline snapshot ring evicted/skipped ${byteEvictionCount} snapshot(s) to stay within ${maxTotalSnapshotBytes} B cap (${totalSnapshotBytes} B retained); adjust maxTotalSnapshotBytes or snapshotIntervalTicks.`,
      measured: totalSnapshotBytes,
      threshold: maxTotalSnapshotBytes,
      tick,
    });
  }

  public checkStepBudget(
    elapsedMs: number,
    tickHz: number,
    currentTick: number,
  ): void {
    if (!this.active) {
      return;
    }
    const tickPeriodMs = 1000 / tickHz;
    const thresholdMs = tickPeriodMs * this.stepRatio;
    if (elapsedMs <= thresholdMs) {
      return;
    }
    if (
      this.lastStepWarnTick >= 0 &&
      currentTick >= this.lastStepWarnTick &&
      currentTick - this.lastStepWarnTick < this.stepCooldownTicks
    ) {
      return;
    }
    this.lastStepWarnTick = currentTick;
    this.emitWarning({
      code: 'step_budget_exceeded',
      severity: 'warn',
      message: `Sim step took ${elapsedMs.toFixed(2)} ms (> ${Math.round(this.stepRatio * 100)}% of ${tickPeriodMs.toFixed(1)} ms tick budget at ${tickHz} Hz).`,
      measured: elapsedMs,
      threshold: thresholdMs,
      tick: currentTick,
    });
  }

  private emitWarning(warning: DevBudgetWarning): void {
    if (this.hostActive) {
      this.postWarningToHost(warning);
    }
    this.onBudgetWarning?.(warning);
  }
}
