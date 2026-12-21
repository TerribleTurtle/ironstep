import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HAPTIC_COOLDOWN_MS,
  DEFAULT_HAPTIC_PATTERNS,
  HapticController,
  classifyViewportPosture,
  createViewportLifecycle,
} from './viewportLifecycle.ts';
import type {
  EventTargetLike,
  ViewportDocumentLike,
  ViewportWindowLike,
} from './viewportLifecycle.ts';

class FakeTarget implements EventTargetLike {
  private readonly listeners = new Map<string, Set<() => void>>();

  public addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  public emit(type: string): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const fn of [...set]) {
      fn();
    }
  }

  public listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

describe('viewportLifecycle runtime primitives', () => {
  it('classifies portrait, short-landscape, tablet, and desktop viewport postures', () => {
    const portraitPhone = classifyViewportPosture(390, 844, true);
    expect(portraitPhone.orientation).toBe('portrait');
    expect(portraitPhone.sizeClass).toBe('compact');
    expect(portraitPhone.isCompactPortrait).toBe(true);
    expect(portraitPhone.isShortLandscape).toBe(false);
    expect(portraitPhone.isCoarsePointer).toBe(true);

    const landscapePhone = classifyViewportPosture(844, 390, true);
    expect(landscapePhone.orientation).toBe('landscape');
    expect(landscapePhone.sizeClass).toBe('compact');
    expect(landscapePhone.isShortLandscape).toBe(true);
    expect(landscapePhone.isCompactPortrait).toBe(false);

    const tablet = classifyViewportPosture(820, 1180, true);
    expect(tablet.orientation).toBe('portrait');
    expect(tablet.sizeClass).toBe('regular');
    expect(tablet.isCompactPortrait).toBe(false);

    const desktop = classifyViewportPosture(1280, 720, false);
    expect(desktop.orientation).toBe('landscape');
    expect(desktop.sizeClass).toBe('wide');
    expect(desktop.isShortLandscape).toBe(false);
  });

  it('coalesces resize signals to 1 rAF, settles orientation across 2 rAFs, and cleans up on dispose', () => {
    const winTarget = new FakeTarget();
    const vvTarget = new FakeTarget();
    const orientTarget = new FakeTarget();
    const docTarget = new FakeTarget();

    let nextRafId = 1;
    const rafQueue = new Map<number, (ts: number) => void>();
    const flushOneRafFrame = (): void => {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) {
        cb(16);
      }
    };

    const fakeWin: ViewportWindowLike = {
      addEventListener: (t, l) => winTarget.addEventListener(t, l),
      removeEventListener: (t, l) => winTarget.removeEventListener(t, l),
      visualViewport: vvTarget,
      screen: { orientation: orientTarget },
      requestAnimationFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafQueue.delete(id);
      },
    };

    let docHidden = false;
    const fakeDoc: ViewportDocumentLike = {
      get hidden() {
        return docHidden;
      },
      addEventListener: (t, l) => docTarget.addEventListener(t, l),
      removeEventListener: (t, l) => docTarget.removeEventListener(t, l),
    };

    let roCallback: (() => void) | null = null;
    let roDisconnected = false;
    let resizeCount = 0;
    let orientSettleCount = 0;
    const visibilityEvents: boolean[] = [];
    let blurCount = 0;

    const handle = createViewportLifecycle({
      element: null,
      windowTarget: fakeWin,
      documentTarget: fakeDoc,
      createResizeObserver: (cb) => {
        roCallback = cb;
        return {
          observe: () => {},
          disconnect: () => {
            roDisconnected = true;
          },
        };
      },
      onResize: () => {
        resizeCount++;
      },
      onOrientationSettle: () => {
        orientSettleCount++;
      },
      onVisibilityChange: (hidden) => {
        visibilityEvents.push(hidden);
      },
      onBlur: () => {
        blurCount++;
      },
    });
    expect(roCallback).toBeNull(); // element was null

    // Coalesce multiple resize sources into 1 rAF
    winTarget.emit('resize');
    vvTarget.emit('resize');
    handle.requestResize();
    expect(resizeCount).toBe(0);
    flushOneRafFrame();
    expect(resizeCount).toBe(1);

    // Orientation triggers immediate coalesced resize + 2-rAF settle
    winTarget.emit('orientationchange');
    expect(orientSettleCount).toBe(0);
    flushOneRafFrame();
    expect(resizeCount).toBe(2);
    expect(orientSettleCount).toBe(0);
    flushOneRafFrame();
    expect(orientSettleCount).toBe(1);

    // Visibility + blur hooks
    docHidden = true;
    docTarget.emit('visibilitychange');
    winTarget.emit('blur');
    expect(visibilityEvents).toEqual([true]);
    expect(blurCount).toBe(1);

    // Dispose detaches every listener and cancels pending rAFs
    orientTarget.emit('change');
    handle.dispose();
    expect(rafQueue.size).toBe(0);
    expect(winTarget.listenerCount('resize')).toBe(0);
    expect(winTarget.listenerCount('orientationchange')).toBe(0);
    expect(winTarget.listenerCount('blur')).toBe(0);
    expect(vvTarget.listenerCount('resize')).toBe(0);
    expect(orientTarget.listenerCount('change')).toBe(0);
    expect(docTarget.listenerCount('visibilitychange')).toBe(0);
    expect(roDisconnected).toBe(false);
  });

  it('throttles haptics by cooldownMs and silences when disabled, muted, or reduced-motion', () => {
    let nowMs = 100;
    let muted = false;
    let reducedMotion = false;
    const calls: Array<number | number[]> = [];

    const haptics = new HapticController({
      cooldownMs: DEFAULT_HAPTIC_COOLDOWN_MS,
      now: () => nowMs,
      isMuted: () => muted,
      prefersReducedMotion: () => reducedMotion,
      vibrate: (pattern) => {
        calls.push(pattern);
        return true;
      },
    });

    expect(haptics.trigger('light')).toBe(true);
    expect(calls).toEqual([DEFAULT_HAPTIC_PATTERNS.light]);

    // Blocked inside 60ms cooldown
    nowMs += 30;
    expect(haptics.trigger('medium')).toBe(false);
    expect(calls.length).toBe(1);

    // Allowed once cooldown elapses
    nowMs += 30;
    expect(haptics.trigger('heavy')).toBe(true);
    expect(calls[1]).toEqual([24, 24, 36]);

    // Muted suppresses haptics
    nowMs += 100;
    muted = true;
    expect(haptics.trigger('warning')).toBe(false);
    muted = false;

    // Reduced-motion suppresses haptics
    reducedMotion = true;
    expect(haptics.trigger('light')).toBe(false);
    reducedMotion = false;

    // Opt-out toggle suppresses haptics
    haptics.setEnabled(false);
    expect(haptics.isEnabled()).toBe(false);
    expect(haptics.trigger('light')).toBe(false);
    haptics.setEnabled(true);
    expect(haptics.trigger(15)).toBe(true);
    expect(calls[2]).toBe(15);

    // Non-finite scalar patterns clamp safely to 0
    nowMs += 100;
    expect(haptics.trigger(Number.NaN)).toBe(true);
    expect(calls[3]).toBe(0);
  });
});
