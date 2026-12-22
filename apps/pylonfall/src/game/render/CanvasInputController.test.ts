import type { PinchStepResult } from '@terribleturtles/ironstep/runtime';
import { describe, expect, it } from 'vitest';
import {
  BUILDING_PYLON,
  BUILDING_WALL,
} from '../sim/config.ts';
import type { PlaceableBuildingId } from '../sim/config.ts';
import {
  CanvasInputController,
  forEachBresenhamTile,
} from './CanvasInputController.ts';
import type {
  CanvasContextMenuEventLike,
  CanvasDocumentTarget,
  CanvasInputCallbacks,
  CanvasInputHost,
  CanvasInputTarget,
  CanvasKeyWindowTarget,
  CanvasKeyboardEventLike,
  CanvasPointerEventLike,
  CanvasWheelEventLike,
} from './CanvasInputController.ts';
import type { CanvasToolMode, PaintToolMode } from './canvasInput.ts';
import { CAMERA_THEME } from './theme.ts';

interface FakeCanvasEventMap {
  readonly focus: undefined;
  readonly blur: undefined;
  readonly contextmenu: CanvasContextMenuEventLike;
  readonly wheel: CanvasWheelEventLike;
  readonly pointerdown: CanvasPointerEventLike;
  readonly pointermove: CanvasPointerEventLike;
  readonly pointerup: CanvasPointerEventLike;
  readonly pointercancel: CanvasPointerEventLike;
  readonly lostpointercapture: CanvasPointerEventLike;
  readonly pointerleave: CanvasPointerEventLike;
}

class FakeCanvas implements CanvasInputTarget {
  public readonly listeners: {
    readonly [K in keyof FakeCanvasEventMap]: Set<
      (event: FakeCanvasEventMap[K]) => void
    >;
  } = {
    focus: new Set(),
    blur: new Set(),
    contextmenu: new Set(),
    wheel: new Set(),
    pointerdown: new Set(),
    pointermove: new Set(),
    pointerup: new Set(),
    pointercancel: new Set(),
    lostpointercapture: new Set(),
    pointerleave: new Set(),
  };
  public readonly capturedPointers = new Set<number>();

  public addEventListener<K extends keyof FakeCanvasEventMap>(
    type: K,
    listener: (event: FakeCanvasEventMap[K]) => void,
    _options?: AddEventListenerOptions,
  ): void {
    this.listeners[type].add(listener);
  }

  public removeEventListener<K extends keyof FakeCanvasEventMap>(
    type: K,
    listener: (event: FakeCanvasEventMap[K]) => void,
  ): void {
    this.listeners[type].delete(listener);
  }

  public setPointerCapture(pointerId: number): void {
    this.capturedPointers.add(pointerId);
  }

  public releasePointerCapture(pointerId: number): void {
    this.capturedPointers.delete(pointerId);
  }

  public totalListenerCount(): number {
    return (
      this.listeners.focus.size +
      this.listeners.blur.size +
      this.listeners.contextmenu.size +
      this.listeners.wheel.size +
      this.listeners.pointerdown.size +
      this.listeners.pointermove.size +
      this.listeners.pointerup.size +
      this.listeners.pointercancel.size +
      this.listeners.lostpointercapture.size +
      this.listeners.pointerleave.size
    );
  }
}

class FakeWindow implements CanvasKeyWindowTarget {
  public readonly keydownListeners = new Set<
    (event: CanvasKeyboardEventLike) => void
  >();
  public readonly keyupListeners = new Set<
    (event: CanvasKeyboardEventLike) => void
  >();
  public readonly genericListeners = new Map<
    string,
    Set<(event: CanvasKeyboardEventLike) => void>
  >();

  public addEventListener(
    type: string,
    listener: (event: CanvasKeyboardEventLike) => void,
  ): void {
    if (type === 'keydown') {
      this.keydownListeners.add(listener);
    } else if (type === 'keyup') {
      this.keyupListeners.add(listener);
    } else {
      let set = this.genericListeners.get(type);
      if (set === undefined) {
        set = new Set();
        this.genericListeners.set(type, set);
      }
      set.add(listener);
    }
  }

  public removeEventListener(
    type: string,
    listener: (event: CanvasKeyboardEventLike) => void,
  ): void {
    if (type === 'keydown') {
      this.keydownListeners.delete(listener);
    } else if (type === 'keyup') {
      this.keyupListeners.delete(listener);
    } else {
      this.genericListeners.get(type)?.delete(listener);
    }
  }

  public requestAnimationFrame(_cb: (timestamp: number) => void): number {
    return 1;
  }

  public cancelAnimationFrame(_id: number): void {
    // no-op
  }

  public totalListenerCount(): number {
    let total = this.keydownListeners.size + this.keyupListeners.size;
    for (const set of this.genericListeners.values()) {
      total += set.size;
    }
    return total;
  }
}

class FakeDocument implements CanvasDocumentTarget {
  public activeElement: unknown = null;
  public hidden = false;
  public readonly listeners = new Map<string, Set<() => void>>();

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

  public totalListenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }
}

function makePointerEvent(
  overrides: Partial<CanvasPointerEventLike> = {},
): CanvasPointerEventLike {
  return {
    type: 'pointerdown',
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    clientX: 0,
    clientY: 0,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

function makeKeyEvent(
  code: string,
  overrides: Partial<CanvasKeyboardEventLike> = {},
): { readonly event: CanvasKeyboardEventLike; isPrevented: () => boolean } {
  let prevented = false;
  return {
    event: {
      code,
      repeat: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: null,
      preventDefault: () => {
        prevented = true;
      },
      ...overrides,
    },
    isPrevented: () => prevented,
  };
}

function createHarness(options?: {
  readonly readOnly?: boolean;
  readonly blocked?: boolean;
  readonly invalidTiles?: ReadonlySet<string>;
}) {
  const canvas = new FakeCanvas();
  const win = new FakeWindow();
  const doc = new FakeDocument();
  let nowMs = 1000;
  let readOnly = options?.readOnly ?? false;
  let blocked = options?.blocked ?? false;
  const invalidTiles = options?.invalidTiles ?? new Set<string>();

  const tileActions: Array<{
    readonly tool: PaintToolMode;
    readonly tx: number;
    readonly ty: number;
    readonly buildingId: PlaceableBuildingId;
  }> = [];
  const rejectedTiles: Array<readonly [number, number]> = [];
  const hoverChanges: Array<readonly [number, number]> = [];
  const selectionChanges: Array<readonly [CanvasToolMode, PlaceableBuildingId]> = [];
  const worldPans: Array<readonly [number, number]> = [];
  const clientPans: Array<readonly [number, number]> = [];
  const zooms: Array<{ readonly x: number; readonly y: number; readonly factor: number }> = [];
  const pinches: PinchStepResult[] = [];
  let pauseToggles = 0;
  let centerCalls = 0;
  let redrawCount = 0;

  const callbacks: CanvasInputCallbacks = {
    onTileAction: (tool, tx, ty, buildingId) => {
      tileActions.push({ tool, tx, ty, buildingId });
    },
    onTogglePause: () => {
      pauseToggles++;
    },
    onHoverTileChange: (tx, ty) => {
      hoverChanges.push([tx, ty]);
    },
    onSelectionChange: (tool, buildingId) => {
      selectionChanges.push([tool, buildingId]);
    },
    isReadOnly: () => readOnly,
    isInputBlocked: () => blocked,
  };

  const host: CanvasInputHost = {
    getMapWidth: () => 80,
    getMapHeight: () => 80,
    getCameraZoom: () => 2,
    clientToTile: (clientX, clientY) => ({
      tx: Math.floor(clientX / 16),
      ty: Math.floor(clientY / 16),
    }),
    panCameraByClientDelta: (dx, dy) => {
      clientPans.push([dx, dy]);
    },
    panCameraByWorldDelta: (dx, dy) => {
      worldPans.push([dx, dy]);
    },
    zoomCameraAtClientPoint: (x, y, factor) => {
      zooms.push({ x, y, factor });
    },
    applyTwoFingerPinch: (pinch) => {
      pinches.push(pinch);
    },
    centerOnCore: () => {
      centerCalls++;
    },
    onViewportResize: () => {
      // no-op
    },
    isPlacementValid: (tx, ty) => !invalidTiles.has(`${tx},${ty}`),
    notifyPlacementRejected: (tx, ty) => {
      rejectedTiles.push([tx, ty]);
    },
    onHoverTileUpdated: () => {
      redrawCount++;
    },
    redrawHoverCursor: () => {
      redrawCount++;
    },
  };

  const controller = new CanvasInputController(callbacks, host, {
    windowTarget: win,
    documentTarget: doc,
    createResizeObserver: null,
    nowMs: () => nowMs,
  });
  controller.attach(canvas, null);

  return {
    controller,
    canvas,
    win,
    doc,
    tileActions,
    rejectedTiles,
    hoverChanges,
    selectionChanges,
    worldPans,
    clientPans,
    zooms,
    pinches,
    getPauseToggles: () => pauseToggles,
    getCenterCalls: () => centerCalls,
    getRedrawCount: () => redrawCount,
    setNowMs: (v: number) => {
      nowMs = v;
    },
    setReadOnly: (v: boolean) => {
      readOnly = v;
    },
    setBlocked: (v: boolean) => {
      blocked = v;
    },
  };
}

describe('CanvasInputController (zero-Pixi DOM input controller)', () => {
  it('interpolates Bresenham paint strokes without diagonal gaps in all directions', () => {
    const diag: Array<readonly [number, number]> = [];
    forEachBresenhamTile(2, 2, 5, 5, (tx, ty) => diag.push([tx, ty]));
    expect(diag).toEqual([
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
    ]);

    const steepRev: Array<readonly [number, number]> = [];
    forEachBresenhamTile(10, 8, 8, 4, (tx, ty) => steepRev.push([tx, ty]));
    expect(steepRev[0]).toEqual([10, 8]);
    expect(steepRev[steepRev.length - 1]).toEqual([8, 4]);
    expect(steepRev.length).toBe(5);
    for (let i = 1; i < steepRev.length; i++) {
      const prev = steepRev[i - 1];
      const curr = steepRev[i];
      expect(Math.abs((curr?.[0] ?? 0) - (prev?.[0] ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs((curr?.[1] ?? 0) - (prev?.[1] ?? 0))).toBeLessThanOrEqual(1);
    }
  });

  it('fills rapid mouse drag strokes with Bresenham tiles and gates rejection flashes to initial clicks', () => {
    const h = createHarness({ invalidTiles: new Set(['3,3', '6,6']) });

    // Initial click on invalid tile (3,3) fires rejection flash and emits 0 builds
    for (const fn of h.canvas.listeners.pointerdown) {
      fn(makePointerEvent({ pointerId: 1, button: 0, clientX: 3 * 16 + 4, clientY: 3 * 16 + 4 }));
    }
    expect(h.tileActions).toHaveLength(0);
    expect(h.rejectedTiles).toEqual([[3, 3]]);

    // Dragging from (3,3) to (6,6) interpolates (3,3)->(4,4)->(5,5)->(6,6), building valid tiles without spamming rejections
    for (const fn of h.canvas.listeners.pointermove) {
      fn(makePointerEvent({ type: 'pointermove', pointerId: 1, clientX: 6 * 16 + 4, clientY: 6 * 16 + 4 }));
    }
    expect(h.tileActions).toEqual([
      { tool: 'place', tx: 4, ty: 4, buildingId: BUILDING_WALL },
      { tool: 'place', tx: 5, ty: 5, buildingId: BUILDING_WALL },
    ]);
    expect(h.rejectedTiles).toEqual([[3, 3]]);

    // Releasing pointer clears drag capture cleanly
    for (const fn of h.canvas.listeners.pointerup) {
      fn(makePointerEvent({ type: 'pointerup', pointerId: 1, clientX: 6 * 16 + 4, clientY: 6 * 16 + 4 }));
    }
    expect(h.canvas.capturedPointers.size).toBe(0);
  });

  it('polls held WASD keys with diagonal normalization and clears held keys when input is blocked', () => {
    const h = createHarness();
    const keyW = makeKeyEvent('KeyW');
    const keyD = makeKeyEvent('KeyD');
    for (const fn of h.win.keydownListeners) {
      fn(keyW.event);
      fn(keyD.event);
    }

    h.controller.updateCamera(0.5);
    const expectedStep =
      (CAMERA_THEME.panSpeedPxPerSec / 2) * 0.5 * CAMERA_THEME.diagonalNormFactor;
    expect(h.worldPans).toHaveLength(1);
    expect(h.worldPans[0]?.[0]).toBeCloseTo(expectedStep, 5);
    expect(h.worldPans[0]?.[1]).toBeCloseTo(-expectedStep, 5);

    // Blocking input clears held keys so unblocking does not resume stale movement
    h.setBlocked(true);
    h.controller.updateCamera(0.5);
    h.setBlocked(false);
    h.controller.updateCamera(0.5);
    expect(h.worldPans).toHaveLength(1);
  });

  it('routes focused-canvas reticle keys, hotkeys, pause, center, and Escape cancel cleanly', () => {
    const h = createHarness();
    h.doc.activeElement = h.canvas;

    // Focus keyboard reticle initializes at Core center (40, 40)
    for (const fn of h.canvas.listeners.focus) {
      fn(undefined);
    }
    expect(h.controller.isKeyboardReticleActive).toBe(true);
    expect(h.controller.hoverTileX).toBe(40);
    expect(h.controller.hoverTileY).toBe(40);

    // ArrowRight steps reticle to (41, 40) and prevents default scrolling
    const right = makeKeyEvent('ArrowRight');
    for (const fn of h.win.keydownListeners) {
      fn(right.event);
    }
    expect(right.isPrevented()).toBe(true);
    expect(h.controller.hoverTileX).toBe(41);
    expect(h.controller.hoverTileY).toBe(40);

    // Building hotkey Digit2 selects Pylon and notifies selection listener
    const digit2 = makeKeyEvent('Digit2');
    for (const fn of h.win.keydownListeners) {
      fn(digit2.event);
    }
    expect(h.controller.getSelectedBuilding()).toBe(BUILDING_PYLON);
    expect(h.selectionChanges).toEqual([['place', BUILDING_PYLON]]);

    // Enter places Pylon at (41, 40)
    const enter = makeKeyEvent('Enter');
    for (const fn of h.win.keydownListeners) {
      fn(enter.event);
    }
    expect(h.tileActions).toEqual([
      { tool: 'place', tx: 41, ty: 40, buildingId: BUILDING_PYLON },
    ]);

    // Space toggles pause, KeyC centers camera, Escape cancels keyboard reticle
    const space = makeKeyEvent('Space');
    const center = makeKeyEvent('KeyC');
    const esc = makeKeyEvent('Escape');
    for (const fn of h.win.keydownListeners) {
      fn(space.event);
      fn(center.event);
      fn(esc.event);
    }
    expect(h.getPauseToggles()).toBe(1);
    expect(h.getCenterCalls()).toBe(1);
    expect(h.controller.isKeyboardReticleActive).toBe(false);
    expect(h.controller.hoverTileX).toBe(-1);
  });

  it('defers touch tap commits until pointerup, delegates pinch zoom, and cleans up every listener on detach()', () => {
    const h = createHarness();

    // Single-finger tap within slop commits on pointerup
    for (const fn of h.canvas.listeners.pointerdown) {
      fn(makePointerEvent({ pointerId: 10, pointerType: 'touch', clientX: 10 * 16 + 4, clientY: 12 * 16 + 4 }));
    }
    expect(h.tileActions).toHaveLength(0);
    for (const fn of h.canvas.listeners.pointerup) {
      fn(makePointerEvent({ type: 'pointerup', pointerId: 10, pointerType: 'touch', clientX: 10 * 16 + 6, clientY: 12 * 16 + 5 }));
    }
    expect(h.tileActions).toEqual([
      { tool: 'place', tx: 10, ty: 12, buildingId: BUILDING_WALL },
    ]);

    // Two-finger pinch delegates to applyTwoFingerPinch and emits zero builds
    for (const fn of h.canvas.listeners.pointerdown) {
      fn(makePointerEvent({ pointerId: 20, pointerType: 'touch', clientX: 100, clientY: 100 }));
      fn(makePointerEvent({ pointerId: 21, pointerType: 'touch', clientX: 200, clientY: 100 }));
    }
    for (const fn of h.canvas.listeners.pointermove) {
      fn(makePointerEvent({ type: 'pointermove', pointerId: 21, pointerType: 'touch', clientX: 260, clientY: 100 }));
    }
    expect(h.pinches.length).toBeGreaterThan(0);
    expect(h.tileActions).toHaveLength(1);

    // Wheel zoom prevents default and calls zoomCameraAtClientPoint
    let wheelPrevented = false;
    for (const fn of h.canvas.listeners.wheel) {
      fn({
        clientX: 300,
        clientY: 200,
        deltaY: -100,
        ctrlKey: false,
        preventDefault: () => {
          wheelPrevented = true;
        },
      });
    }
    expect(wheelPrevented).toBe(true);
    expect(h.zooms).toHaveLength(1);
    expect(h.zooms[0]?.factor).toBeGreaterThan(1);

    // Detach removes every single canvas, window, and document listener cleanly
    expect(h.canvas.totalListenerCount()).toBe(10);
    h.controller.detach();
    expect(h.canvas.totalListenerCount()).toBe(0);
    expect(h.win.totalListenerCount()).toBe(0);
    expect(h.doc.totalListenerCount()).toBe(0);
  });
});
