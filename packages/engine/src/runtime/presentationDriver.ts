import { Q10_SCALE } from '../sim/types.ts';
import type { RenderFrame } from '../sim/types.ts';
import type { ViteHotLike } from './workerHost.ts';
import type {
  ConfirmedTickEvent,
  WorkerFrameKind,
  WorkerTelemetry,
} from './workerProtocol.ts';

export const DEFAULT_MIN_FRAME_DT_MS = 0.1 as const;
export const DEFAULT_MAX_FRAME_DT_MS = 100 as const;
export const DEFAULT_INITIAL_FPS = 60 as const;
export const DEFAULT_FPS_SMOOTHING = 0.1 as const;

function clampNumber(
  value: number,
  min: number,
  max: number,
  fallback: number,
): number {
  if (Number.isNaN(value)) return fallback;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clampUnitAlpha(alpha: number): number {
  if (alpha <= 0) return 0;
  if (alpha >= 1) return 1;
  return Number.isNaN(alpha) ? 1 : alpha;
}

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Linearly interpolate two Q10 fixed-point coordinates (`prevQ10` -> `currQ10`) at
 * render factor `alpha` (clamped to `[0, 1]`, with `NaN` snapping safely to `1`),
 * returning a floating-point coordinate scaled by `scale` (defaults to `1`, i.e. logical units;
 * pass tile pixel size to obtain screen/world pixels directly).
 */
export function lerpQ10ToFloat(
  prevQ10: number,
  currQ10: number,
  alpha: number,
  scale = 1,
): number {
  const clamped = clampUnitAlpha(alpha);
  return ((prevQ10 + (currQ10 - prevQ10) * clamped) / Q10_SCALE) * scale;
}

/** Minimal animation-frame host interface satisfied by browser `window` and test harnesses. */
export interface PresentationRafHost {
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}

/** Structural simulation frame source satisfied by `WorkerHost` and direct in-process hosts. */
export interface PresentationFrameSource<TWorldDelta, THud = undefined> {
  getFrontFrame(): RenderFrame<TWorldDelta, THud> | null;
  getInterpolationAlpha(nowMs?: number): number;
  getLastFrameKind?(): WorkerFrameKind | null;
  getTelemetry?(): WorkerTelemetry | null;
  drainConfirmedEvents?(): readonly ConfirmedTickEvent<THud>[];
}

/** Timing metadata passed to presentation hooks on each animation frame. */
export interface PresentationStepInfo {
  readonly nowMs: number;
  readonly dtMs: number;
  readonly dtSec: number;
  readonly fps: number;
}

export interface PresentationDriverOptions<TWorldDelta, THud = undefined> {
  readonly source: PresentationFrameSource<TWorldDelta, THud>;
  readonly onRender: (
    frame: RenderFrame<TWorldDelta, THud>,
    alpha: number,
    info: PresentationStepInfo,
  ) => void;
  readonly onIdle?: (info: PresentationStepInfo) => void;
  readonly onLiveTick?: (
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry | null,
  ) => void;
  /**
   * Fires strictly once per authoritative confirmed tick (drained from `source.drainConfirmedEvents()`
   * when available, or synthesized on advancing `'live'` frames for legacy sources).
   * Ideal for irreversible audio, scoring, and progression cues in rollback games.
   */
  readonly onConfirmedTick?: (
    event: ConfirmedTickEvent<THud>,
    telemetry: WorkerTelemetry | null,
  ) => void;
  readonly onBeforeRender?: (info: PresentationStepInfo) => void;
  readonly onAfterRender?: (
    info: PresentationStepInfo,
    telemetry: WorkerTelemetry | null,
  ) => void;
  readonly onRenderError?: (error: unknown, info: PresentationStepInfo) => void;
  readonly hot?: ViteHotLike;
  readonly rafHost?: PresentationRafHost | null;
  readonly now?: () => number;
  readonly minFrameDtMs?: number;
  readonly maxFrameDtMs?: number;
  readonly initialFps?: number;
  readonly fpsSmoothing?: number;
}

function resolveDefaultRafHost(): PresentationRafHost | null {
  if (
    typeof globalThis.requestAnimationFrame === 'function' &&
    typeof globalThis.cancelAnimationFrame === 'function'
  ) {
    return {
      requestAnimationFrame: (callback) =>
        globalThis.requestAnimationFrame(callback),
      cancelAnimationFrame: (handle) => {
        globalThis.cancelAnimationFrame(handle);
      },
    };
  }
  return null;
}

/**
 * Headless-safe `requestAnimationFrame` presentation loop over a simulation frame source.
 * Computes clamped frame delta & smoothed FPS, interpolates render alpha via `source`,
 * dispatches tick-deduped `onLiveTick` strictly for `'live'` frames, and tears down cleanly
 * via `dispose()` or Vite HMR.
 */
export class PresentationDriver<TWorldDelta, THud = undefined> {
  private readonly source: PresentationFrameSource<TWorldDelta, THud>;
  private readonly onRender: PresentationDriverOptions<TWorldDelta, THud>['onRender'];
  private readonly onIdle: PresentationDriverOptions<TWorldDelta, THud>['onIdle'];
  private readonly onLiveTick: PresentationDriverOptions<TWorldDelta, THud>['onLiveTick'];
  private readonly onConfirmedTick: PresentationDriverOptions<TWorldDelta, THud>['onConfirmedTick'];
  private readonly onBeforeRender: PresentationDriverOptions<TWorldDelta, THud>['onBeforeRender'];
  private readonly onAfterRender: PresentationDriverOptions<TWorldDelta, THud>['onAfterRender'];
  private readonly onRenderError: PresentationDriverOptions<TWorldDelta, THud>['onRenderError'];
  private readonly rafHost: PresentationRafHost | null;
  private readonly nowFn: () => number;
  private readonly minFrameDtMs: number;
  private readonly maxFrameDtMs: number;
  private readonly initialFps: number;
  private readonly fpsSmoothing: number;

  private rafId: number | null = null;
  private running = false;
  private disposed = false;
  private lastFrameMs: number | null = null;
  private fpsEma: number;

  private hasLiveWatermark = false;
  private lastSessionId = 0;
  private lastBranchId = 0;
  private lastTick = -1;

  private hasConfirmedWatermark = false;
  private lastConfirmedSessionId = 0;
  private lastConfirmedBranchId = 0;
  private lastConfirmedTick = -1;

  private readonly boundOnRaf = (nowMs: number): void => {
    this.rafId = null;
    if (!this.running || this.disposed) {
      return;
    }
    try {
      this.step(nowMs);
    } catch (err: unknown) {
      this.stop();
      throw err;
    }
    this.scheduleNextRaf();
  };

  public constructor(options: PresentationDriverOptions<TWorldDelta, THud>) {
    this.source = options.source;
    this.onRender = options.onRender;
    this.onIdle = options.onIdle;
    this.onLiveTick = options.onLiveTick;
    this.onConfirmedTick = options.onConfirmedTick;
    this.onBeforeRender = options.onBeforeRender;
    this.onAfterRender = options.onAfterRender;
    this.onRenderError = options.onRenderError;
    this.rafHost =
      options.rafHost !== undefined ? options.rafHost : resolveDefaultRafHost();
    this.nowFn = options.now ?? defaultNowMs;

    const rawMinDt = options.minFrameDtMs ?? DEFAULT_MIN_FRAME_DT_MS;
    this.minFrameDtMs =
      Number.isFinite(rawMinDt) && rawMinDt > 0 && Number.isFinite(1000 / rawMinDt)
        ? rawMinDt
        : DEFAULT_MIN_FRAME_DT_MS;

    const rawMaxDt = options.maxFrameDtMs ?? DEFAULT_MAX_FRAME_DT_MS;
    this.maxFrameDtMs =
      Number.isFinite(rawMaxDt) && rawMaxDt >= this.minFrameDtMs
        ? rawMaxDt
        : Math.max(this.minFrameDtMs, DEFAULT_MAX_FRAME_DT_MS);

    const rawInitialFps = options.initialFps ?? DEFAULT_INITIAL_FPS;
    this.initialFps =
      Number.isFinite(rawInitialFps) && rawInitialFps > 0
        ? rawInitialFps
        : DEFAULT_INITIAL_FPS;

    const rawSmoothing = options.fpsSmoothing ?? DEFAULT_FPS_SMOOTHING;
    this.fpsSmoothing =
      Number.isFinite(rawSmoothing) && rawSmoothing > 0 && rawSmoothing <= 1
        ? rawSmoothing
        : DEFAULT_FPS_SMOOTHING;

    this.fpsEma = this.initialFps;

    if (options.hot !== undefined) {
      this.bindHmrDispose(options.hot);
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getFps(): number {
    return this.fpsEma;
  }

  public start(): void {
    if (this.disposed || this.running) {
      return;
    }
    this.running = true;
    this.lastFrameMs = null;
    this.scheduleNextRaf();
  }

  public stop(): void {
    if (!this.running && this.rafId === null) {
      return;
    }
    this.running = false;
    this.lastFrameMs = null;
    if (this.rafId !== null && this.rafHost !== null) {
      const pending = this.rafId;
      this.rafId = null;
      this.rafHost.cancelAnimationFrame(pending);
    }
  }

  public step(nowMs?: number): void {
    if (this.disposed) {
      return;
    }

    let safeNowMs: number;
    if (nowMs !== undefined && Number.isFinite(nowMs)) {
      safeNowMs = nowMs;
    } else {
      const fallbackNow = this.nowFn();
      safeNowMs = Number.isFinite(fallbackNow) ? fallbackNow : (this.lastFrameMs ?? 0);
    }

    const defaultDtMs = clampNumber(
      1000 / this.initialFps,
      this.minFrameDtMs,
      this.maxFrameDtMs,
      this.minFrameDtMs,
    );
    const dtMs =
      this.lastFrameMs === null
        ? defaultDtMs
        : clampNumber(
            safeNowMs - this.lastFrameMs,
            this.minFrameDtMs,
            this.maxFrameDtMs,
            defaultDtMs,
          );
    this.lastFrameMs = safeNowMs;

    const instantFps = 1000 / dtMs;
    if (Number.isFinite(instantFps)) {
      this.fpsEma =
        this.fpsEma * (1 - this.fpsSmoothing) + instantFps * this.fpsSmoothing;
    }

    const info: PresentationStepInfo = {
      nowMs: safeNowMs,
      dtMs,
      dtSec: dtMs * 0.001,
      fps: this.fpsEma,
    };

    this.onBeforeRender?.(info);
    if (this.disposed) {
      return;
    }

    const frame = this.source.getFrontFrame();
    const telemetry = this.source.getTelemetry?.() ?? null;
    const frameKind = this.source.getLastFrameKind?.() ?? null;

    if (frame !== null) {
      this.dispatchConfirmedTicks(frame, telemetry, frameKind);
      if (this.disposed) {
        return;
      }
      this.dispatchLiveTickIfNew(frame, telemetry, frameKind);
      if (this.disposed) {
        return;
      }

      const alpha = clampUnitAlpha(this.source.getInterpolationAlpha(safeNowMs));
      if (this.onRenderError !== undefined) {
        try {
          this.onRender(frame, alpha, info);
        } catch (err: unknown) {
          this.onRenderError(err, info);
        }
      } else {
        this.onRender(frame, alpha, info);
      }
    } else {
      this.hasLiveWatermark = false;
      this.lastTick = -1;
      if (this.onIdle !== undefined) {
        if (this.onRenderError !== undefined) {
          try {
            this.onIdle(info);
          } catch (err: unknown) {
            this.onRenderError(err, info);
          }
        } else {
          this.onIdle(info);
        }
      }
    }

    if (this.disposed) {
      return;
    }
    const afterTelemetry =
      this.source.getTelemetry !== undefined ? this.source.getTelemetry() : null;
    this.onAfterRender?.(info, afterTelemetry);
  }

  private scheduleNextRaf(): void {
    if (!this.running || this.disposed || this.rafHost === null || this.rafId !== null) {
      return;
    }
    try {
      this.rafId = this.rafHost.requestAnimationFrame(this.boundOnRaf);
    } catch (err: unknown) {
      this.running = false;
      this.lastFrameMs = null;
      this.rafId = null;
      throw err;
    }
  }

  public bindHmrDispose(hot: ViteHotLike | undefined): void {
    hot?.dispose(() => {
      this.dispose();
    });
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stop();
    this.hasLiveWatermark = false;
    this.lastSessionId = 0;
    this.lastBranchId = 0;
    this.lastTick = -1;
    this.hasConfirmedWatermark = false;
    this.lastConfirmedSessionId = 0;
    this.lastConfirmedBranchId = 0;
    this.lastConfirmedTick = -1;
  }

  private dispatchConfirmedTicks(
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry | null,
    frameKind: WorkerFrameKind | null,
  ): void {
    if (this.onConfirmedTick === undefined) {
      return;
    }
    if (this.source.drainConfirmedEvents !== undefined) {
      const events = this.source.drainConfirmedEvents();
      for (let i = 0; i < events.length; i += 1) {
        if (this.disposed) return;
        const ev = events[i];
        if (ev === undefined) continue;
        const resetWatermark =
          !this.hasConfirmedWatermark ||
          ev.sessionId !== this.lastConfirmedSessionId ||
          ev.branchId !== this.lastConfirmedBranchId;
        if (resetWatermark || ev.tick > this.lastConfirmedTick) {
          this.hasConfirmedWatermark = true;
          this.lastConfirmedSessionId = ev.sessionId;
          this.lastConfirmedBranchId = ev.branchId;
          this.lastConfirmedTick = ev.tick;
          this.onConfirmedTick(ev, telemetry);
        }
      }
      return;
    }

    // Fallback for custom PresentationFrameSource mocks without drainConfirmedEvents()
    if (frameKind !== 'live') {
      return;
    }
    const sessionId = telemetry?.sessionId ?? 0;
    const branchId = frame.meta.branchId;
    const confirmedTick = telemetry?.confirmedTick ?? frame.meta.tick;
    if (confirmedTick !== frame.meta.tick) {
      return;
    }
    const resetWatermark =
      !this.hasConfirmedWatermark ||
      sessionId !== this.lastConfirmedSessionId ||
      branchId !== this.lastConfirmedBranchId;
    if (resetWatermark || confirmedTick > this.lastConfirmedTick) {
      this.hasConfirmedWatermark = true;
      this.lastConfirmedSessionId = sessionId;
      this.lastConfirmedBranchId = branchId;
      this.lastConfirmedTick = confirmedTick;
      this.onConfirmedTick(
        {
          sessionId,
          branchId,
          tick: confirmedTick,
          hashes: frame.meta.hashes,
        },
        telemetry,
      );
    }
  }

  private dispatchLiveTickIfNew(
    frame: RenderFrame<TWorldDelta, THud>,
    telemetry: WorkerTelemetry | null,
    frameKind: WorkerFrameKind | null,
  ): void {
    const sessionId = telemetry?.sessionId ?? 0;
    const branchId = frame.meta.branchId;
    const tick = frame.meta.tick;

    if (frameKind === 'live') {
      const isNewTick =
        !this.hasLiveWatermark ||
        sessionId !== this.lastSessionId ||
        branchId !== this.lastBranchId ||
        tick !== this.lastTick;
      if (isNewTick) {
        this.hasLiveWatermark = true;
        this.lastSessionId = sessionId;
        this.lastBranchId = branchId;
        this.lastTick = tick;
        this.onLiveTick?.(frame, telemetry);
      }
      return;
    }

    if (frameKind === 'seek' || frameKind === 'catchup') {
      this.hasLiveWatermark = true;
      this.lastSessionId = sessionId;
      this.lastBranchId = branchId;
      this.lastTick = tick;
    }
  }
}
