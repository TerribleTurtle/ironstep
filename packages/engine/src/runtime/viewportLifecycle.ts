export type ViewportOrientation = 'portrait' | 'landscape';
export type ViewportSizeClass = 'compact' | 'regular' | 'wide';

export interface ViewportPosture {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly orientation: ViewportOrientation;
  readonly sizeClass: ViewportSizeClass;
  readonly isCoarsePointer: boolean;
  readonly isShortLandscape: boolean;
  readonly isCompactPortrait: boolean;
  readonly shortAxisPx: number;
  readonly longAxisPx: number;
}

export const COMPACT_SHORT_AXIS_MAX_PX = 540 as const;
export const COMPACT_WIDTH_MAX_PX = 640 as const;
export const REGULAR_WIDTH_MAX_PX = 1024 as const;
export const SHORT_LANDSCAPE_MAX_HEIGHT_PX = 500 as const;

/**
 * Pure viewport posture classifier for responsive canvas & HUD adaptation.
 * Zero browser globals required.
 */
export function classifyViewportPosture(
  widthPx: number,
  heightPx: number,
  isCoarsePointer = false,
): ViewportPosture {
  const safeW = Number.isFinite(widthPx) && widthPx > 0 ? widthPx : 0;
  const safeH = Number.isFinite(heightPx) && heightPx > 0 ? heightPx : 0;
  const orientation: ViewportOrientation = safeH > safeW ? 'portrait' : 'landscape';
  const shortAxisPx = Math.min(safeW, safeH);
  const longAxisPx = Math.max(safeW, safeH);

  let sizeClass: ViewportSizeClass;
  if (shortAxisPx < COMPACT_SHORT_AXIS_MAX_PX || safeW < COMPACT_WIDTH_MAX_PX) {
    sizeClass = 'compact';
  } else if (safeW < REGULAR_WIDTH_MAX_PX) {
    sizeClass = 'regular';
  } else {
    sizeClass = 'wide';
  }

  return {
    widthPx: safeW,
    heightPx: safeH,
    orientation,
    sizeClass,
    isCoarsePointer,
    isShortLandscape:
      orientation === 'landscape' && safeH > 0 && safeH <= SHORT_LANDSCAPE_MAX_HEIGHT_PX,
    isCompactPortrait:
      orientation === 'portrait' && safeW > 0 && safeW <= COMPACT_SHORT_AXIS_MAX_PX,
    shortAxisPx,
    longAxisPx,
  };
}

export interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface ViewportWindowLike extends EventTargetLike {
  readonly visualViewport?: EventTargetLike | null;
  readonly screen?: { readonly orientation?: EventTargetLike | null } | null;
  requestAnimationFrame(cb: (timestamp: number) => void): number;
  cancelAnimationFrame(id: number): void;
}

export interface ViewportDocumentLike extends EventTargetLike {
  readonly hidden?: boolean;
  readonly visibilityState?: string;
}

/** Structural element target observed by `ResizeObserverInstanceLike` (satisfied by DOM `Element` and headless stubs). */
export type ViewportElementLike = object;

export interface ResizeObserverInstanceLike {
  observe(target: ViewportElementLike): void;
  disconnect(): void;
}

export type ResizeObserverFactory = (
  callback: () => void,
) => ResizeObserverInstanceLike;

export interface ViewportLifecycleOptions {
  readonly element?: ViewportElementLike | null;
  readonly windowTarget?: ViewportWindowLike | null;
  readonly documentTarget?: ViewportDocumentLike | null;
  readonly createResizeObserver?: ResizeObserverFactory | null;
  readonly onResize?: () => void;
  readonly onOrientationSettle?: () => void;
  readonly onVisibilityChange?: (hidden: boolean) => void;
  readonly onBlur?: () => void;
}

export interface ViewportLifecycleHandle {
  requestResize(): void;
  dispose(): void;
}

function resolveDefaultWindow(): ViewportWindowLike | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return window;
}

function resolveDefaultDocument(): ViewportDocumentLike | null {
  if (typeof document === 'undefined') {
    return null;
  }
  return document;
}

function createDefaultResizeObserver(callback: () => void): ResizeObserverInstanceLike | null {
  if (typeof ResizeObserver === 'undefined' || typeof Element === 'undefined') {
    return null;
  }
  const observer = new ResizeObserver(() => {
    callback();
  });
  return {
    observe(target: ViewportElementLike): void {
      if (target instanceof Element) {
        observer.observe(target);
      }
    },
    disconnect(): void {
      observer.disconnect();
    },
  };
}

/**
 * Headless-safe viewport & lifecycle observer combining:
 * - Coalesced single-rAF `ResizeObserver` + `window.resize` + `visualViewport.resize`
 * - Two-rAF settle callback on `orientationchange` / `screen.orientation.change`
 * - `document.visibilitychange` and `window.blur` hooks for clearing stuck inputs
 */
export function createViewportLifecycle(
  options: ViewportLifecycleOptions,
): ViewportLifecycleHandle {
  const win =
    options.windowTarget !== undefined ? options.windowTarget : resolveDefaultWindow();
  const doc =
    options.documentTarget !== undefined
      ? options.documentTarget
      : resolveDefaultDocument();

  let disposed = false;
  let resizeRafId = 0;
  let orientRaf1 = 0;
  let orientRaf2 = 0;

  const scheduleResize = (): void => {
    if (disposed || options.onResize === undefined) {
      return;
    }
    if (win === null) {
      options.onResize();
      return;
    }
    if (resizeRafId !== 0) {
      return;
    }
    resizeRafId = win.requestAnimationFrame(() => {
      resizeRafId = 0;
      if (!disposed) {
        options.onResize?.();
      }
    });
  };

  const cancelOrientationRafs = (): void => {
    if (win === null) return;
    if (orientRaf1 !== 0) {
      win.cancelAnimationFrame(orientRaf1);
      orientRaf1 = 0;
    }
    if (orientRaf2 !== 0) {
      win.cancelAnimationFrame(orientRaf2);
      orientRaf2 = 0;
    }
  };

  const onOrientation = (): void => {
    if (disposed) return;
    scheduleResize();
    if (options.onOrientationSettle === undefined) {
      return;
    }
    if (win === null) {
      options.onOrientationSettle();
      return;
    }
    cancelOrientationRafs();
    orientRaf1 = win.requestAnimationFrame(() => {
      orientRaf1 = 0;
      if (disposed) return;
      orientRaf2 = win.requestAnimationFrame(() => {
        orientRaf2 = 0;
        if (!disposed) {
          options.onOrientationSettle?.();
        }
      });
    });
  };

  const onVisibility = (): void => {
    if (disposed || options.onVisibilityChange === undefined) {
      return;
    }
    const hidden =
      doc !== null
        ? doc.hidden === true || doc.visibilityState === 'hidden'
        : false;
    options.onVisibilityChange(hidden);
  };

  const onBlur = (): void => {
    if (disposed) return;
    options.onBlur?.();
  };

  const visualViewport = win?.visualViewport ?? null;
  const screenOrientation = win?.screen?.orientation ?? null;

  if (win !== null) {
    win.addEventListener('resize', scheduleResize);
    win.addEventListener('orientationchange', onOrientation);
    if (options.onBlur !== undefined) {
      win.addEventListener('blur', onBlur);
    }
    visualViewport?.addEventListener('resize', scheduleResize);
    screenOrientation?.addEventListener('change', onOrientation);
  }

  if (doc !== null && options.onVisibilityChange !== undefined) {
    doc.addEventListener('visibilitychange', onVisibility);
  }

  let resizeObserver: ResizeObserverInstanceLike | null = null;
  if (options.element !== undefined && options.element !== null) {
    if (options.createResizeObserver !== undefined) {
      resizeObserver =
        options.createResizeObserver !== null
          ? options.createResizeObserver(scheduleResize)
          : null;
    } else {
      resizeObserver = createDefaultResizeObserver(scheduleResize);
    }
    resizeObserver?.observe(options.element);
  }

  return {
    requestResize(): void {
      scheduleResize();
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (win !== null) {
        if (resizeRafId !== 0) {
          win.cancelAnimationFrame(resizeRafId);
          resizeRafId = 0;
        }
        cancelOrientationRafs();
        win.removeEventListener('resize', scheduleResize);
        win.removeEventListener('orientationchange', onOrientation);
        if (options.onBlur !== undefined) {
          win.removeEventListener('blur', onBlur);
        }
        visualViewport?.removeEventListener('resize', scheduleResize);
        screenOrientation?.removeEventListener('change', onOrientation);
      }
      if (doc !== null && options.onVisibilityChange !== undefined) {
        doc.removeEventListener('visibilitychange', onVisibility);
      }
      if (resizeObserver !== null) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
    },
  };
}

export const DEFAULT_HAPTIC_COOLDOWN_MS = 60 as const;

export type HapticPattern = number | readonly number[];
export type HapticCueIntensity = 'light' | 'medium' | 'heavy' | 'warning';

export const DEFAULT_HAPTIC_PATTERNS: Readonly<Record<HapticCueIntensity, HapticPattern>> = {
  light: 10,
  medium: 18,
  heavy: [24, 24, 36],
  warning: [14, 28, 14],
} as const;

export interface HapticControllerOptions {
  readonly cooldownMs?: number;
  readonly enabled?: boolean;
  readonly vibrate?: (pattern: number | number[]) => boolean;
  readonly now?: () => number;
  readonly isMuted?: () => boolean;
  readonly prefersReducedMotion?: () => boolean;
}

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function defaultPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function defaultVibrate(pattern: number | number[]): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
    return false;
  }
  try {
    return navigator.vibrate(pattern);
  } catch {
    return false;
  }
}

function resolveHapticPattern(
  cue: HapticPattern | HapticCueIntensity,
): number | number[] {
  const raw = typeof cue === 'string' ? DEFAULT_HAPTIC_PATTERNS[cue] : cue;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  }
  const copy: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (val !== undefined && Number.isFinite(val)) {
      copy.push(Math.max(0, Math.round(val)));
    }
  }
  return copy;
}

/**
 * Progressive, cooldown-throttled `navigator.vibrate` controller.
 * Automatically silences itself when disabled, muted, reduced-motion is active,
 * or within `cooldownMs` (default `60 ms`) of the previous cue.
 */
export class HapticController {
  private readonly cooldownMs: number;
  private readonly vibrateFn: (pattern: number | number[]) => boolean;
  private readonly nowFn: () => number;
  private readonly isMutedFn: (() => boolean) | undefined;
  private readonly prefersReducedMotionFn: () => boolean;

  private enabled: boolean;
  private lastTriggeredMs = Number.NEGATIVE_INFINITY;

  public constructor(options: HapticControllerOptions = {}) {
    const rawCooldown = options.cooldownMs ?? DEFAULT_HAPTIC_COOLDOWN_MS;
    this.cooldownMs =
      Number.isFinite(rawCooldown) && rawCooldown >= 0
        ? rawCooldown
        : DEFAULT_HAPTIC_COOLDOWN_MS;
    this.enabled = options.enabled ?? true;
    this.vibrateFn = options.vibrate ?? defaultVibrate;
    this.nowFn = options.now ?? defaultNowMs;
    this.isMutedFn = options.isMuted;
    this.prefersReducedMotionFn =
      options.prefersReducedMotion ?? defaultPrefersReducedMotion;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public resetCooldown(): void {
    this.lastTriggeredMs = Number.NEGATIVE_INFINITY;
  }

  public trigger(cue: HapticPattern | HapticCueIntensity): boolean {
    if (!this.enabled) {
      return false;
    }
    if (this.isMutedFn?.() === true) {
      return false;
    }
    if (this.prefersReducedMotionFn()) {
      return false;
    }
    const now = this.nowFn();
    if (now - this.lastTriggeredMs < this.cooldownMs) {
      return false;
    }
    const resolved = resolveHapticPattern(cue);
    let ok: boolean;
    try {
      ok = this.vibrateFn(resolved);
    } catch {
      return false;
    }
    if (ok) {
      this.lastTriggeredMs = now;
    }
    return ok;
  }
}
