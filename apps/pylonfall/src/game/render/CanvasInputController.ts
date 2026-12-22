import {
  TouchPointerSession,
  createViewportLifecycle,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from '@terribleturtles/ironstep/runtime';
import type {
  PinchStepResult,
  ResizeObserverFactory,
  ViewportDocumentLike,
  ViewportLifecycleHandle,
  ViewportWindowLike,
} from '@terribleturtles/ironstep/runtime';
import {
  BUILDING_DEFS,
  BUILDING_WALL,
  PLACEABLE_BUILDING_IDS,
} from '../sim/config.ts';
import type { PlaceableBuildingId } from '../sim/config.ts';
import {
  classifyCanvasKeyDown,
  isEditableElement,
  shouldClearHoverOnPointerLeave,
  shouldReleasePointerHoverSuppression,
  stepKeyboardReticleTile,
} from './canvasInput.ts';
import type { CanvasToolMode, PaintToolMode } from './canvasInput.ts';
import { CAMERA_THEME } from './theme.ts';

export interface CanvasInputCallbacks {
  readonly onTileAction?: (
    tool: PaintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ) => void;
  readonly onTogglePause?: () => void;
  readonly onHoverTileChange?: (tileX: number, tileY: number) => void;
  readonly onSelectionChange?: (
    tool: CanvasToolMode,
    buildingId: PlaceableBuildingId,
  ) => void;
  readonly isReadOnly?: () => boolean;
  readonly isInputBlocked?: () => boolean;
}

export interface CanvasInputHost {
  readonly getMapWidth: () => number;
  readonly getMapHeight: () => number;
  readonly getCameraZoom: () => number;
  readonly clientToTile: (
    clientX: number,
    clientY: number,
  ) => { readonly tx: number; readonly ty: number };
  readonly panCameraByClientDelta: (dx: number, dy: number) => void;
  readonly panCameraByWorldDelta: (dx: number, dy: number) => void;
  readonly zoomCameraAtClientPoint: (
    clientX: number,
    clientY: number,
    factor: number,
  ) => void;
  readonly applyTwoFingerPinch: (pinch: PinchStepResult) => void;
  readonly centerOnCore: () => void;
  readonly onViewportResize: () => void;
  readonly isPlacementValid: (
    tx: number,
    ty: number,
    buildingId: PlaceableBuildingId,
  ) => boolean;
  readonly notifyPlacementRejected: (tx: number, ty: number) => void;
  readonly onHoverTileUpdated: (tx: number, ty: number) => void;
  readonly redrawHoverCursor: () => void;
}

export interface CanvasPointerEventLike {
  readonly type: string;
  readonly pointerId: number;
  readonly pointerType: string;
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

export interface CanvasWheelEventLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly deltaY: number;
  readonly ctrlKey: boolean;
  preventDefault(): void;
}

export interface CanvasKeyboardEventLike {
  readonly code: string;
  readonly repeat: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly target: EventTarget | null;
  preventDefault(): void;
}

export interface CanvasContextMenuEventLike {
  preventDefault(): void;
}

export interface CanvasInputTarget {
  addEventListener(type: 'focus', listener: () => void): void;
  addEventListener(type: 'blur', listener: () => void): void;
  addEventListener(
    type: 'contextmenu',
    listener: (event: CanvasContextMenuEventLike) => void,
  ): void;
  addEventListener(
    type: 'wheel',
    listener: (event: CanvasWheelEventLike) => void,
    options?: AddEventListenerOptions,
  ): void;
  addEventListener(
    type: 'pointerdown',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  addEventListener(
    type: 'pointermove',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  addEventListener(
    type: 'pointerup',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  addEventListener(
    type: 'pointercancel',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  addEventListener(
    type: 'lostpointercapture',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  addEventListener(
    type: 'pointerleave',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  removeEventListener(type: 'focus', listener: () => void): void;
  removeEventListener(type: 'blur', listener: () => void): void;
  removeEventListener(
    type: 'contextmenu',
    listener: (event: CanvasContextMenuEventLike) => void,
  ): void;
  removeEventListener(
    type: 'wheel',
    listener: (event: CanvasWheelEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pointerdown',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pointermove',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pointerup',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pointercancel',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  removeEventListener(
    type: 'lostpointercapture',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pointerleave',
    listener: (event: CanvasPointerEventLike) => void,
  ): void;
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
}

export interface CanvasKeyWindowTarget extends ViewportWindowLike {
  addEventListener(
    type: 'keydown',
    listener: (event: CanvasKeyboardEventLike) => void,
  ): void;
  addEventListener(
    type: 'keyup',
    listener: (event: CanvasKeyboardEventLike) => void,
  ): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(
    type: 'keydown',
    listener: (event: CanvasKeyboardEventLike) => void,
  ): void;
  removeEventListener(
    type: 'keyup',
    listener: (event: CanvasKeyboardEventLike) => void,
  ): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface CanvasDocumentTarget extends ViewportDocumentLike {
  readonly activeElement: unknown;
}

export interface CanvasInputEnvironment {
  readonly windowTarget?: CanvasKeyWindowTarget | null;
  readonly documentTarget?: CanvasDocumentTarget | null;
  readonly createResizeObserver?: ResizeObserverFactory | null;
  readonly nowMs?: () => number;
}

/**
 * Zero-allocation Bresenham grid line traversal from `(fromX, fromY)` to `(toX, toY)`
 * inclusive, used so rapid wall-drags never leave diagonal gaps.
 */
export function forEachBresenhamTile(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  visit: (tx: number, ty: number) => void,
): void {
  let x0 = fromX;
  let y0 = fromY;
  const dx = Math.abs(toX - x0);
  const dy = Math.abs(toY - y0);
  const sx = x0 < toX ? 1 : -1;
  const sy = y0 < toY ? 1 : -1;
  let err = dx - dy;

  while (true) {
    visit(x0, y0);
    if (x0 === toX && y0 === toY) break;
    const e2 = err * 2;
    if (e2 > -dy) {
      err -= dy;
      x0 += sx;
    }
    if (e2 < dx) {
      err += dx;
      y0 += sy;
    }
  }
}

function buildHotkeyToBuildingMap(): ReadonlyMap<string, PlaceableBuildingId> {
  const hotkeys = new Map<string, PlaceableBuildingId>();
  for (let i = 0; i < PLACEABLE_BUILDING_IDS.length; i++) {
    const id = PLACEABLE_BUILDING_IDS[i];
    if (id === undefined) continue;
    const key = BUILDING_DEFS[id].hotkey;
    if (key.length > 0) {
      hotkeys.set(`Digit${key}`, id);
    }
  }
  return hotkeys;
}

function resolveWindowTarget(
  override: CanvasKeyWindowTarget | null | undefined,
): CanvasKeyWindowTarget | null {
  if (override !== undefined) {
    return override;
  }
  return typeof window !== 'undefined' ? window : null;
}

function resolveDocumentTarget(
  override: CanvasDocumentTarget | null | undefined,
): CanvasDocumentTarget | null {
  if (override !== undefined) {
    return override;
  }
  return typeof document !== 'undefined' ? document : null;
}

/**
 * Zero-Pixi stateful DOM input controller for Pylon Fall's tactical canvas.
 * Owns pointer/touch/wheel/keyboard event binding, Bresenham paint-stroke
 * buffering, hover/keyboard reticle state, and WASD camera pan polling.
 */
export class CanvasInputController {
  private readonly callbacks: CanvasInputCallbacks;
  private readonly host: CanvasInputHost;
  private readonly hotkeyToBuilding: ReadonlyMap<string, PlaceableBuildingId>;
  private readonly env: CanvasInputEnvironment;
  private readonly nowMs: () => number;

  private canvas: CanvasInputTarget | null = null;
  private boundWindow: CanvasKeyWindowTarget | null = null;
  private boundDocument: CanvasDocumentTarget | null = null;
  private viewportLifecycle: ViewportLifecycleHandle | null = null;

  private activeTool: CanvasToolMode = 'place';
  private selectedBuildingId: PlaceableBuildingId = BUILDING_WALL;
  private _hoverTileX = -1;
  private _hoverTileY = -1;
  private lastPointerClientX = 0;
  private lastPointerClientY = 0;
  private hasPointerInCanvas = false;
  private _keyboardReticleActive = false;
  private suppressPointerHover = false;
  private lastPointerDownMs = -1000;

  private readonly heldKeys = new Set<string>();
  private readonly touchSession = new TouchPointerSession();
  private pendingTouchTool: CanvasToolMode = 'inspect';
  private pendingTouchTileX = -1;
  private pendingTouchTileY = -1;

  private dragMode: 'none' | 'pan' | 'place' | 'remove' = 'none';
  private activeDragPointerId = -1;
  private lastPanClientX = 0;
  private lastPanClientY = 0;
  private lastPaintTileX = -1;
  private lastPaintTileY = -1;

  public constructor(
    callbacks: CanvasInputCallbacks,
    host: CanvasInputHost,
    env: CanvasInputEnvironment = {},
  ) {
    this.callbacks = callbacks;
    this.host = host;
    this.env = env;
    this.nowMs = env.nowMs ?? (() => performance.now());
    this.hotkeyToBuilding = buildHotkeyToBuildingMap();
  }

  public get hoverTileX(): number {
    return this._hoverTileX;
  }

  public get hoverTileY(): number {
    return this._hoverTileY;
  }

  public get isKeyboardReticleActive(): boolean {
    return this._keyboardReticleActive;
  }

  public setTool(tool: CanvasToolMode): void {
    this.activeTool = tool;
    this.host.redrawHoverCursor();
  }

  public getTool(): CanvasToolMode {
    return this.activeTool;
  }

  public setSelectedBuilding(buildingId: PlaceableBuildingId): void {
    this.selectedBuildingId = buildingId;
    this.activeTool = 'place';
    this.host.redrawHoverCursor();
  }

  public getSelectedBuilding(): PlaceableBuildingId {
    return this.selectedBuildingId;
  }

  public clampKeyboardReticleToMap(mapWidth: number, mapHeight: number): void {
    if (
      this._keyboardReticleActive &&
      this._hoverTileX >= 0 &&
      this._hoverTileY >= 0 &&
      mapWidth > 0 &&
      mapHeight > 0
    ) {
      this._hoverTileX = Math.max(0, Math.min(mapWidth - 1, this._hoverTileX));
      this._hoverTileY = Math.max(0, Math.min(mapHeight - 1, this._hoverTileY));
    }
  }

  public attach(canvas: CanvasInputTarget, hostElement: Element | null): void {
    this.detach();
    const win = resolveWindowTarget(this.env.windowTarget);
    const doc = resolveDocumentTarget(this.env.documentTarget);
    this.canvas = canvas;
    this.boundWindow = win;
    this.boundDocument = doc;

    win?.addEventListener('keydown', this.onKeyDown);
    win?.addEventListener('keyup', this.onKeyUp);
    this.viewportLifecycle = createViewportLifecycle({
      element: hostElement,
      ...(win !== null ? { windowTarget: win } : {}),
      ...(doc !== null ? { documentTarget: doc } : {}),
      ...(this.env.createResizeObserver !== undefined
        ? { createResizeObserver: this.env.createResizeObserver }
        : {}),
      onResize: () => {
        this.host.onViewportResize();
      },
      onOrientationSettle: () => {
        this.host.onViewportResize();
      },
      onBlur: this.handleViewportBlur,
      onVisibilityChange: (hidden) => {
        if (hidden) {
          this.handleViewportBlur();
        }
      },
    });
    canvas.addEventListener('focus', this.onCanvasFocus);
    canvas.addEventListener('blur', this.onCanvasBlur);
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUpOrCancel);
    canvas.addEventListener('pointercancel', this.onPointerUpOrCancel);
    canvas.addEventListener('lostpointercapture', this.onLostPointerCapture);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
  }

  public detach(): void {
    if (this.boundWindow !== null) {
      this.boundWindow.removeEventListener('keydown', this.onKeyDown);
      this.boundWindow.removeEventListener('keyup', this.onKeyUp);
      this.boundWindow = null;
    }
    this.boundDocument = null;
    if (this.viewportLifecycle !== null) {
      this.viewportLifecycle.dispose();
      this.viewportLifecycle = null;
    }
    const canvas = this.canvas;
    if (canvas !== null) {
      canvas.removeEventListener('focus', this.onCanvasFocus);
      canvas.removeEventListener('blur', this.onCanvasBlur);
      canvas.removeEventListener('contextmenu', this.onContextMenu);
      canvas.removeEventListener('wheel', this.onWheel);
      canvas.removeEventListener('pointerdown', this.onPointerDown);
      canvas.removeEventListener('pointermove', this.onPointerMove);
      canvas.removeEventListener('pointerup', this.onPointerUpOrCancel);
      canvas.removeEventListener('pointercancel', this.onPointerUpOrCancel);
      canvas.removeEventListener('lostpointercapture', this.onLostPointerCapture);
      canvas.removeEventListener('pointerleave', this.onPointerLeave);
    }
    this.heldKeys.clear();
    this.touchSession.reset(canvas);
    this.dragMode = 'none';
    this.activeDragPointerId = -1;
    this.lastPaintTileX = -1;
    this.lastPaintTileY = -1;
    this.canvas = null;
  }

  public cancelActiveInteraction(): boolean {
    const hadDrag = this.dragMode !== 'none';
    const hadTouch =
      this.touchSession.activeCount > 0 ||
      this.touchSession.gestureState.phase !== 'idle';
    const hadReticle = this._keyboardReticleActive;
    if (hadTouch) {
      this.touchSession.reset(this.canvas);
    }
    if (hadDrag) {
      const dragId = this.activeDragPointerId;
      this.dragMode = 'none';
      this.activeDragPointerId = -1;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      if (this.canvas !== null && dragId >= 0) {
        tryReleasePointerCapture(this.canvas, dragId);
      }
    }
    if (hadReticle) {
      this._keyboardReticleActive = false;
      this.suppressPointerHover = false;
      if (!this.hasPointerInCanvas) {
        this.updateHoverTile(-1, -1);
        return true;
      }
    }
    if (hadDrag || hadTouch || hadReticle) {
      this.host.redrawHoverCursor();
      return true;
    }
    return false;
  }

  public updateCamera(dtSec: number): void {
    if (this.canvas === null) return;
    if (this.callbacks.isInputBlocked?.() === true) {
      this.heldKeys.clear();
      return;
    }

    let moveX = 0;
    let moveY = 0;
    if (this.heldKeys.has('KeyW') || this.heldKeys.has('ArrowUp')) moveY -= 1;
    if (this.heldKeys.has('KeyS') || this.heldKeys.has('ArrowDown')) moveY += 1;
    if (this.heldKeys.has('KeyA') || this.heldKeys.has('ArrowLeft')) moveX -= 1;
    if (this.heldKeys.has('KeyD') || this.heldKeys.has('ArrowRight')) moveX += 1;

    if (moveX !== 0 || moveY !== 0) {
      const invLen =
        moveX !== 0 && moveY !== 0 ? CAMERA_THEME.diagonalNormFactor : 1;
      const step =
        (CAMERA_THEME.panSpeedPxPerSec / this.host.getCameraZoom()) * dtSec * invLen;
      this.host.panCameraByWorldDelta(moveX * step, moveY * step);
    }
  }

  public refreshHoverFromLastPointer(): void {
    if (this.canvas === null || !this.hasPointerInCanvas || this.suppressPointerHover) {
      return;
    }
    const { tx, ty } = this.host.clientToTile(
      this.lastPointerClientX,
      this.lastPointerClientY,
    );
    this.updateHoverTile(tx, ty);
  }

  private updateHoverTile(tx: number, ty: number): void {
    if (tx !== this._hoverTileX || ty !== this._hoverTileY) {
      this._hoverTileX = tx;
      this._hoverTileY = ty;
      this.host.onHoverTileUpdated(tx, ty);
      this.callbacks.onHoverTileChange?.(tx, ty);
    }
  }

  private emitTileStroke(
    tool: PaintToolMode,
    toTx: number,
    toTy: number,
    isInitialClick: boolean,
  ): void {
    if (this.lastPaintTileX === -1 || this.lastPaintTileY === -1) {
      this.emitSingleTile(tool, toTx, toTy, isInitialClick);
      this.lastPaintTileX = toTx;
      this.lastPaintTileY = toTy;
      return;
    }

    forEachBresenhamTile(
      this.lastPaintTileX,
      this.lastPaintTileY,
      toTx,
      toTy,
      (x0, y0) => {
        this.emitSingleTile(tool, x0, y0, false);
      },
    );

    this.lastPaintTileX = toTx;
    this.lastPaintTileY = toTy;
  }

  private emitSingleTile(
    tool: PaintToolMode,
    tx: number,
    ty: number,
    isInitialClick: boolean,
  ): void {
    if (
      this.callbacks.isInputBlocked?.() === true ||
      this.callbacks.isReadOnly?.() === true
    ) {
      return;
    }
    const mapWidth = this.host.getMapWidth();
    const mapHeight = this.host.getMapHeight();
    if (tx < 0 || ty < 0 || tx >= mapWidth || ty >= mapHeight) {
      return;
    }
    if (tool === 'place') {
      if (!this.host.isPlacementValid(tx, ty, this.selectedBuildingId)) {
        if (isInitialClick) {
          this.host.notifyPlacementRejected(tx, ty);
        }
        return;
      }
    }
    this.callbacks.onTileAction?.(tool, tx, ty, this.selectedBuildingId);
  }

  private selectBuildingHotkey(buildingId: PlaceableBuildingId): void {
    this.setSelectedBuilding(buildingId);
    this.callbacks.onSelectionChange?.(this.activeTool, this.selectedBuildingId);
  }

  private readonly onCanvasFocus = (): void => {
    if (this.canvas === null) return;
    if (this.nowMs() - this.lastPointerDownMs < 150) {
      return;
    }
    this._keyboardReticleActive = true;
    this.suppressPointerHover = true;
    this.heldKeys.delete('ArrowUp');
    this.heldKeys.delete('ArrowDown');
    this.heldKeys.delete('ArrowLeft');
    this.heldKeys.delete('ArrowRight');
    const mapWidth = this.host.getMapWidth();
    const mapHeight = this.host.getMapHeight();
    if (
      this._hoverTileX < 0 ||
      this._hoverTileY < 0 ||
      this._hoverTileX >= mapWidth ||
      this._hoverTileY >= mapHeight
    ) {
      this._hoverTileX = mapWidth >> 1;
      this._hoverTileY = mapHeight >> 1;
    }
    this.host.redrawHoverCursor();
  };

  private readonly onCanvasBlur = (): void => {
    const wasKeyboard = this._keyboardReticleActive;
    this._keyboardReticleActive = false;
    this.suppressPointerHover = false;
    this.lastPointerDownMs = -1000;
    if (wasKeyboard && !this.hasPointerInCanvas && this.dragMode === 'none') {
      this.updateHoverTile(-1, -1);
    } else if (wasKeyboard) {
      this.host.redrawHoverCursor();
    }
  };

  private readonly onKeyDown = (event: CanvasKeyboardEventLike): void => {
    const isInputBlocked = this.callbacks.isInputBlocked?.() === true;
    if (isInputBlocked) {
      this.heldKeys.clear();
      return;
    }
    const isReadOnly = this.callbacks.isReadOnly?.() === true;
    const canvasFocused =
      this.canvas !== null &&
      this.boundDocument !== null &&
      this.boundDocument.activeElement === this.canvas;
    const hotkeyBuilding = this.hotkeyToBuilding.get(event.code);

    const action = classifyCanvasKeyDown({
      code: event.code,
      repeat: event.repeat,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      canvasFocused,
      isEditable: typeof HTMLElement !== 'undefined' && isEditableElement(event.target),
      isInputBlocked,
      isReadOnly,
      hasBuildingHotkey: hotkeyBuilding !== undefined,
    });

    switch (action) {
      case 'ignore':
        return;
      case 'cancel':
        this.cancelActiveInteraction();
        return;
      case 'reticle_step': {
        event.preventDefault();
        this.heldKeys.delete('ArrowUp');
        this.heldKeys.delete('ArrowDown');
        this.heldKeys.delete('ArrowLeft');
        this.heldKeys.delete('ArrowRight');
        this._keyboardReticleActive = true;
        this.suppressPointerHover = true;
        const next = stepKeyboardReticleTile(
          this._hoverTileX,
          this._hoverTileY,
          event.code,
          this.host.getMapWidth(),
          this.host.getMapHeight(),
        );
        if (next !== null) {
          if (next.tx !== this._hoverTileX || next.ty !== this._hoverTileY) {
            this.updateHoverTile(next.tx, next.ty);
          } else {
            this.host.redrawHoverCursor();
          }
        }
        return;
      }
      case 'reticle_place_or_remove': {
        event.preventDefault();
        this._keyboardReticleActive = true;
        this.suppressPointerHover = true;
        const mapWidth = this.host.getMapWidth();
        const mapHeight = this.host.getMapHeight();
        if (
          this._hoverTileX < 0 ||
          this._hoverTileY < 0 ||
          this._hoverTileX >= mapWidth ||
          this._hoverTileY >= mapHeight
        ) {
          this._hoverTileX = mapWidth >> 1;
          this._hoverTileY = mapHeight >> 1;
          this.host.redrawHoverCursor();
        }
        if (this.activeTool === 'place') {
          this.emitSingleTile(
            'place',
            this._hoverTileX,
            this._hoverTileY,
            !event.repeat,
          );
        } else if (this.activeTool === 'remove') {
          this.emitSingleTile(
            'remove',
            this._hoverTileX,
            this._hoverTileY,
            !event.repeat,
          );
        }
        return;
      }
      case 'reticle_remove': {
        event.preventDefault();
        this._keyboardReticleActive = true;
        this.suppressPointerHover = true;
        const mapWidth = this.host.getMapWidth();
        const mapHeight = this.host.getMapHeight();
        if (
          this._hoverTileX < 0 ||
          this._hoverTileY < 0 ||
          this._hoverTileX >= mapWidth ||
          this._hoverTileY >= mapHeight
        ) {
          this._hoverTileX = mapWidth >> 1;
          this._hoverTileY = mapHeight >> 1;
          this.host.redrawHoverCursor();
        }
        this.emitSingleTile(
          'remove',
          this._hoverTileX,
          this._hoverTileY,
          !event.repeat,
        );
        return;
      }
      case 'toggle_pause':
        event.preventDefault();
        if (!event.repeat) {
          this.callbacks.onTogglePause?.();
        }
        return;
      case 'center_camera':
        this.host.centerOnCore();
        return;
      case 'select_building':
        if (hotkeyBuilding !== undefined) {
          this.selectBuildingHotkey(hotkeyBuilding);
        }
        return;
      case 'select_remove':
        this.setTool('remove');
        this.callbacks.onSelectionChange?.(this.activeTool, this.selectedBuildingId);
        return;
      case 'pan_key':
        this.heldKeys.add(event.code);
        return;
    }
  };

  private readonly onKeyUp = (event: CanvasKeyboardEventLike): void => {
    this.heldKeys.delete(event.code);
  };

  private readonly handleViewportBlur = (): void => {
    this.heldKeys.clear();
    if (this.canvas !== null && this.activeDragPointerId >= 0) {
      tryReleasePointerCapture(this.canvas, this.activeDragPointerId);
    }
    this.dragMode = 'none';
    this.activeDragPointerId = -1;
    this.lastPaintTileX = -1;
    this.lastPaintTileY = -1;
    this.touchSession.reset(this.canvas);
  };

  private readonly onContextMenu = (event: CanvasContextMenuEventLike): void => {
    event.preventDefault();
  };

  private readonly onWheel = (event: CanvasWheelEventLike): void => {
    event.preventDefault();
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;
    // Trackpad pinch gestures report ctrlKey=true with smaller deltaY values.
    const sensitivity = event.ctrlKey
      ? CAMERA_THEME.wheelSensitivityPinch
      : CAMERA_THEME.wheelSensitivityMouse;
    const clampedDelta = Math.max(
      -CAMERA_THEME.wheelDeltaClamp,
      Math.min(CAMERA_THEME.wheelDeltaClamp, event.deltaY),
    );
    const factor = Math.exp(-clampedDelta * sensitivity);
    this.host.zoomCameraAtClientPoint(event.clientX, event.clientY, factor);
  };

  private readonly onPointerDown = (event: CanvasPointerEventLike): void => {
    if (this.canvas === null || this.callbacks.isInputBlocked?.() === true) {
      return;
    }
    trySetPointerCapture(this.canvas, event.pointerId);
    this.lastPointerDownMs = this.nowMs();
    const wasKeyboardReticle = this._keyboardReticleActive;
    this._keyboardReticleActive = false;
    this.suppressPointerHover = false;
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;
    if (wasKeyboardReticle) {
      this.host.redrawHoverCursor();
    }

    if (event.pointerType === 'touch') {
      const { tx, ty } = this.host.clientToTile(event.clientX, event.clientY);
      const readOnly = this.callbacks.isReadOnly?.() === true;
      const effectiveTool: CanvasToolMode =
        readOnly || this.activeTool === 'inspect' ? 'inspect' : this.activeTool;
      const wasIdle =
        this.touchSession.activeCount === 0 &&
        this.touchSession.gestureState.phase === 'idle';
      if (wasIdle) {
        this.pendingTouchTool = effectiveTool;
        this.pendingTouchTileX = tx;
        this.pendingTouchTileY = ty;
      }
      const action = this.touchSession.onPointerDown(
        event.pointerId,
        event.clientX,
        event.clientY,
        effectiveTool === 'inspect' ? 'pan' : 'suppress_on_slop',
      );
      if (action.kind === 'enter_pinch') {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
      } else if (
        this.touchSession.gestureState.phase === 'pending_tap' &&
        this.pendingTouchTool !== 'inspect'
      ) {
        this.updateHoverTile(tx, ty);
      }
      return;
    }

    if (event.button === 1 || (event.button === 0 && event.shiftKey)) {
      this.dragMode = 'pan';
      this.activeDragPointerId = event.pointerId;
      this.lastPanClientX = event.clientX;
      this.lastPanClientY = event.clientY;
      return;
    }

    const readOnly = this.callbacks.isReadOnly?.() === true;

    if (event.button === 2) {
      const { tx, ty } = this.host.clientToTile(event.clientX, event.clientY);
      this.updateHoverTile(tx, ty);
      if (readOnly) {
        return;
      }
      this.dragMode = 'remove';
      this.activeDragPointerId = event.pointerId;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      this.emitTileStroke('remove', tx, ty, true);
      return;
    }

    if (event.button === 0) {
      const { tx, ty } = this.host.clientToTile(event.clientX, event.clientY);
      this.updateHoverTile(tx, ty);
      if (readOnly) {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
        this.lastPaintTileX = -1;
        this.lastPaintTileY = -1;
        return;
      }
      let tool: PaintToolMode;
      if (event.altKey) {
        tool = 'remove';
      } else if (this.activeTool === 'inspect') {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
        this.lastPaintTileX = -1;
        this.lastPaintTileY = -1;
        return;
      } else {
        tool = this.activeTool;
      }
      this.dragMode = tool;
      this.activeDragPointerId = event.pointerId;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      this.emitTileStroke(tool, tx, ty, true);
    }
  };

  private readonly onPointerMove = (event: CanvasPointerEventLike): void => {
    if (event.pointerType === 'touch') {
      if (!this.touchSession.hasPointer(event.pointerId)) {
        return;
      }
      this.suppressPointerHover = false;
      this._keyboardReticleActive = false;
      this.lastPointerClientX = event.clientX;
      this.lastPointerClientY = event.clientY;
      this.hasPointerInCanvas = true;
      const step = this.touchSession.onPointerMove(
        event.pointerId,
        event.clientX,
        event.clientY,
      );
      if (step.action.kind === 'pinch_move' && step.pinch !== null) {
        this.host.applyTwoFingerPinch(step.pinch);
      } else if (step.action.kind === 'pan_delta') {
        this.host.panCameraByClientDelta(step.action.dx, step.action.dy);
      }
      return;
    }

    if (
      !shouldReleasePointerHoverSuppression(
        this.suppressPointerHover,
        this.hasPointerInCanvas,
        this.lastPointerClientX,
        this.lastPointerClientY,
        event.clientX,
        event.clientY,
      )
    ) {
      return;
    }
    const wasKeyboardReticle = this._keyboardReticleActive;
    this.suppressPointerHover = false;
    this._keyboardReticleActive = false;
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;

    const { tx, ty } = this.host.clientToTile(event.clientX, event.clientY);
    if (tx !== this._hoverTileX || ty !== this._hoverTileY) {
      this.updateHoverTile(tx, ty);
    } else if (wasKeyboardReticle) {
      this.host.redrawHoverCursor();
    }

    if (event.pointerId !== this.activeDragPointerId) {
      return;
    }

    if (this.dragMode === 'pan') {
      const dx = event.clientX - this.lastPanClientX;
      const dy = event.clientY - this.lastPanClientY;
      this.lastPanClientX = event.clientX;
      this.lastPanClientY = event.clientY;
      this.host.panCameraByClientDelta(dx, dy);
      return;
    }

    if (
      (this.dragMode === 'place' || this.dragMode === 'remove') &&
      (tx !== this.lastPaintTileX || ty !== this.lastPaintTileY)
    ) {
      this.emitTileStroke(this.dragMode, tx, ty, false);
    }
  };

  private readonly onPointerUpOrCancel = (event: CanvasPointerEventLike): void => {
    if (event.pointerType === 'touch') {
      const action = this.touchSession.onPointerEnd(
        event.pointerId,
        event.clientX,
        event.clientY,
        {
          isCancel: event.type === 'pointercancel',
          isBlocked: this.callbacks.isInputBlocked?.() === true,
        },
      );
      if (action.kind === 'tap_commit') {
        const readOnly = this.callbacks.isReadOnly?.() === true;
        if (
          !readOnly &&
          (this.pendingTouchTool === 'place' || this.pendingTouchTool === 'remove')
        ) {
          this.updateHoverTile(this.pendingTouchTileX, this.pendingTouchTileY);
          this.lastPaintTileX = -1;
          this.lastPaintTileY = -1;
          this.emitTileStroke(
            this.pendingTouchTool,
            this.pendingTouchTileX,
            this.pendingTouchTileY,
            true,
          );
        } else if (this.pendingTouchTool === 'inspect') {
          const { tx, ty } = this.host.clientToTile(action.endX, action.endY);
          this.updateHoverTile(tx, ty);
        }
      }
    }
    if (event.pointerId === this.activeDragPointerId) {
      this.dragMode = 'none';
      this.activeDragPointerId = -1;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
    }
    if (this.canvas !== null) {
      tryReleasePointerCapture(this.canvas, event.pointerId);
    }
  };

  private readonly onLostPointerCapture = (event: CanvasPointerEventLike): void => {
    if (event.pointerType === 'touch' || this.touchSession.hasPointer(event.pointerId)) {
      this.touchSession.onLostPointerCapture(event.pointerId);
    }
    if (event.pointerId === this.activeDragPointerId) {
      this.dragMode = 'none';
      this.activeDragPointerId = -1;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
    }
  };

  private readonly onPointerLeave = (event: CanvasPointerEventLike): void => {
    this.hasPointerInCanvas = false;
    this.lastPointerDownMs = -1000;
    if (
      shouldClearHoverOnPointerLeave(
        event.pointerType,
        this.activeTool,
        this.callbacks.isReadOnly?.() === true,
        this.dragMode !== 'none',
        this._keyboardReticleActive,
      )
    ) {
      this.updateHoverTile(-1, -1);
    }
  };
}
