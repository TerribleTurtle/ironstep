import type { ServerClockPongPayload } from '../protocol/index.ts';
import { DEFAULT_TICK_HZ, tickHzToMs, validateTickHz } from '../sim/types.ts';
import type { PeerLinkStatus } from '../sim/types.ts';

export const DEFAULT_ROLLBACK_MAX_DELAY_TICKS = 4 as const;
export const DEFAULT_CLOCK_DILATION_MAX_DELTA = 0.05 as const;
export const DEFAULT_CLOCK_DILATION_DEADBAND_TICKS = 0.25 as const;
export const DEFAULT_AUTO_DELAY_INCREASE_SAMPLES = 3 as const;
export const DEFAULT_AUTO_DELAY_DECREASE_SAMPLES = 6 as const;

const MAX_SAMPLE_RTT_MS = 2000 as const;
const RTT_EMA_ALPHA = 0.2 as const;
const JITTER_EMA_ALPHA = 0.2 as const;
const DILATION_GAIN_PER_TICK = 0.02 as const;

export interface RollbackClockControllerOptions {
  readonly tickHz?: number;
  readonly maxRollbackFrames?: number;
  /** Fixed local input delay (`0..4`, defaults to `0`). */
  readonly fixedInputDelayTicks?: number;
  /** Enable conservative auto-delay with asymmetric increase/decrease hysteresis (defaults to `false`). */
  readonly autoInputDelay?: boolean;
  readonly minAutoDelayTicks?: number;
  readonly maxAutoDelayTicks?: number;
  readonly increaseHysteresisSamples?: number;
  readonly decreaseHysteresisSamples?: number;
}

export interface RollbackClockSample {
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly clockOffsetMs: number;
  readonly rateMultiplier: number;
  readonly clockDilationPct: number;
  readonly inputDelayTicks: number;
  readonly inputDelayChanged: boolean;
}

function clamp(val: number, min: number, max: number): number {
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

/**
 * Lightweight RTT/jitter estimator, smooth sub-millisecond clock dilation controller,
 * conservative auto-delay hysteresis controller, and peer-link classifier for rollback clients.
 */
export class RollbackClockController {
  private tickHz: number;
  private tickMs: number;
  private readonly maxRollbackFrames: number;
  private readonly autoInputDelay: boolean;
  private readonly minAutoDelayTicks: number;
  private readonly maxAutoDelayTicks: number;
  private readonly increaseHysteresisSamples: number;
  private readonly decreaseHysteresisSamples: number;
  private readonly initialDelayTicks: number;

  private hasSample = false;
  private rttMs = 0;
  private lastRawRttMs = 0;
  private jitterMs = 0;
  private clockOffsetMs = 0;
  private rateMultiplier = 1;
  private inputDelayTicks: number;
  private increaseStreak = 0;
  private decreaseStreak = 0;

  public constructor(options: RollbackClockControllerOptions = {}) {
    this.tickHz = validateTickHz(options.tickHz ?? DEFAULT_TICK_HZ);
    this.tickMs = tickHzToMs(this.tickHz);
    this.maxRollbackFrames = Math.max(
      2,
      Math.trunc(options.maxRollbackFrames ?? 16),
    );
    this.minAutoDelayTicks = clamp(
      Math.trunc(options.minAutoDelayTicks ?? 0),
      0,
      DEFAULT_ROLLBACK_MAX_DELAY_TICKS,
    );
    this.maxAutoDelayTicks = clamp(
      Math.trunc(options.maxAutoDelayTicks ?? DEFAULT_ROLLBACK_MAX_DELAY_TICKS),
      this.minAutoDelayTicks,
      DEFAULT_ROLLBACK_MAX_DELAY_TICKS,
    );
    this.autoInputDelay = options.autoInputDelay === true;
    this.initialDelayTicks = clamp(
      Math.trunc(options.fixedInputDelayTicks ?? 0),
      0,
      DEFAULT_ROLLBACK_MAX_DELAY_TICKS,
    );
    this.inputDelayTicks = this.initialDelayTicks;
    this.increaseHysteresisSamples = Math.max(
      1,
      Math.trunc(
        options.increaseHysteresisSamples ?? DEFAULT_AUTO_DELAY_INCREASE_SAMPLES,
      ),
    );
    this.decreaseHysteresisSamples = Math.max(
      1,
      Math.trunc(
        options.decreaseHysteresisSamples ?? DEFAULT_AUTO_DELAY_DECREASE_SAMPLES,
      ),
    );
  }

  public updateTickHz(tickHz: number): void {
    this.tickHz = validateTickHz(tickHz);
    this.tickMs = tickHzToMs(this.tickHz);
  }

  public reset(): void {
    this.hasSample = false;
    this.rttMs = 0;
    this.lastRawRttMs = 0;
    this.jitterMs = 0;
    this.clockOffsetMs = 0;
    this.rateMultiplier = 1;
    this.inputDelayTicks = this.initialDelayTicks;
    this.increaseStreak = 0;
    this.decreaseStreak = 0;
  }

  public getRttMs(): number {
    return this.rttMs;
  }

  public getJitterMs(): number {
    return this.jitterMs;
  }

  public getClockOffsetMs(): number {
    return this.clockOffsetMs;
  }

  public getRateMultiplier(): number {
    return this.rateMultiplier;
  }

  public getClockDilationPct(): number {
    return (this.rateMultiplier - 1) * 100;
  }

  public getInputDelayTicks(): number {
    return this.inputDelayTicks;
  }

  /** Ingest a server `CLOCK_PONG` sample and compute updated pacing & auto-delay decisions. */
  public recordPong(
    pong: ServerClockPongPayload,
    nowMs: number,
    currentPredictedTick: number,
  ): RollbackClockSample {
    const nowU32 = Math.trunc(nowMs) >>> 0;
    const rawElapsed = (nowU32 - (pong.clientSendMs >>> 0)) >>> 0;
    const sampleRtt = Math.min(MAX_SAMPLE_RTT_MS, rawElapsed);

    if (!this.hasSample) {
      this.hasSample = true;
      this.rttMs = sampleRtt;
      this.lastRawRttMs = sampleRtt;
      this.jitterMs = 0;
    } else {
      const rttDelta = Math.abs(sampleRtt - this.lastRawRttMs);
      this.lastRawRttMs = sampleRtt;
      this.rttMs = this.rttMs * (1 - RTT_EMA_ALPHA) + sampleRtt * RTT_EMA_ALPHA;
      this.jitterMs =
        this.jitterMs * (1 - JITTER_EMA_ALPHA) + rttDelta * JITTER_EMA_ALPHA;
    }

    // Estimate current server tick at pong arrival, plus ideal client lead so inputs land on time.
    const oneWayMs = this.rttMs * 0.5;
    const estimatedServerTick = pong.serverTick + oneWayMs / this.tickMs;
    const maxLeadTicks = Math.max(1, Math.min(this.maxRollbackFrames - 2, 12));
    const desiredLeadTicks = clamp(
      (oneWayMs + Math.min(this.tickMs, this.jitterMs)) / this.tickMs,
      0.5,
      maxLeadTicks,
    );
    const idealClientTick = estimatedServerTick + desiredLeadTicks;
    const leadErrorTicks = idealClientTick - currentPredictedTick;
    this.clockOffsetMs = leadErrorTicks * this.tickMs;

    if (Math.abs(leadErrorTicks) < DEFAULT_CLOCK_DILATION_DEADBAND_TICKS) {
      this.rateMultiplier = 1;
    } else {
      const delta = clamp(
        leadErrorTicks * DILATION_GAIN_PER_TICK,
        -DEFAULT_CLOCK_DILATION_MAX_DELTA,
        DEFAULT_CLOCK_DILATION_MAX_DELTA,
      );
      this.rateMultiplier = 1 + delta;
    }

    let inputDelayChanged = false;
    if (this.autoInputDelay) {
      const targetDelay = clamp(
        Math.floor((oneWayMs + this.jitterMs) / (this.tickMs * 2)),
        this.minAutoDelayTicks,
        this.maxAutoDelayTicks,
      );
      if (targetDelay > this.inputDelayTicks) {
        this.increaseStreak += 1;
        this.decreaseStreak = 0;
        if (this.increaseStreak >= this.increaseHysteresisSamples) {
          this.inputDelayTicks = Math.min(
            this.maxAutoDelayTicks,
            this.inputDelayTicks + 1,
          );
          this.increaseStreak = 0;
          inputDelayChanged = true;
        }
      } else if (targetDelay < this.inputDelayTicks) {
        this.decreaseStreak += 1;
        this.increaseStreak = 0;
        if (this.decreaseStreak >= this.decreaseHysteresisSamples) {
          this.inputDelayTicks = Math.max(
            this.minAutoDelayTicks,
            this.inputDelayTicks - 1,
          );
          this.decreaseStreak = 0;
          inputDelayChanged = true;
        }
      } else {
        this.increaseStreak = 0;
        this.decreaseStreak = 0;
      }
    }

    return {
      rttMs: this.rttMs,
      jitterMs: this.jitterMs,
      clockOffsetMs: this.clockOffsetMs,
      rateMultiplier: this.rateMultiplier,
      clockDilationPct: this.getClockDilationPct(),
      inputDelayTicks: this.inputDelayTicks,
      inputDelayChanged,
    };
  }

  /** Classify a peer's link status using connection state, tick lag, RTT, and jitter. */
  public classifyPeerLink(
    connected: boolean,
    ticksBehind: number,
  ): PeerLinkStatus {
    if (!connected) {
      return 'disconnected';
    }
    if (ticksBehind >= this.maxRollbackFrames || this.rttMs >= 450) {
      return 'stalled';
    }
    if (
      ticksBehind >= Math.max(4, Math.floor(this.maxRollbackFrames / 2)) ||
      this.rttMs >= 180 ||
      this.jitterMs >= 60
    ) {
      return 'degraded';
    }
    return 'nominal';
  }
}
