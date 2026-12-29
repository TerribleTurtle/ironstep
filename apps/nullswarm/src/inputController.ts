import {
  isPrimaryPointerButton,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from '@terribleturtles/ironstep/runtime';
import { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import {
  ACTION_DASH,
  ACTION_DRAFT_MASK,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  INPUT_EDGE_MASK,
  INPUT_MOVE_MASK,
} from './game/sim/config.ts';
import {
  classifyNullSwarmHotkey,
  flushNullSwarmInputDelta,
  mapKeyToMoveBit,
} from './ui/hudHelpers.ts';
import {
  combineMoveMasks,
  computeMouseSteerMoveMask,
} from './ui/TouchControls.ts';

const MOUSE_STEER_STORAGE_KEY = 'nullswarm.input.mouseSteer' as const;

function readStoredMouseSteer(): boolean {
  try {
    const raw = window.localStorage.getItem(MOUSE_STEER_STORAGE_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
  } catch {
    // Ignore storage access errors
  }
  return true;
}

function writeStoredMouseSteer(enabled: boolean): void {
  try {
    window.localStorage.setItem(MOUSE_STEER_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage access errors
  }
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export interface NullSwarmInputControllerDeps {
  readonly stageEl: HTMLElement;
  readonly unlockAudio: () => void;
  readonly onToggleMute: () => void;
  readonly resetTouchControls: () => void;
  readonly isAnyModalOpen: () => boolean;
  readonly isBlockingModalOpen: () => boolean;
  readonly isSoloDraftOpen: () => boolean;
  readonly isPaused: () => boolean;
  readonly isCoopActive: () => boolean;
  readonly isInCoopLobby: () => boolean;
  readonly isCoopConnected: () => boolean;
  readonly onOpenPauseMenu: () => void;
  readonly onTogglePause: () => void;
  readonly onSubmitDraftPick: (choice: 1 | 2 | 3) => void;
  readonly onSendCoopInputByte: (byte: number) => void;
  readonly onEnqueueSoloInputByte: (byte: number) => void;
}

/**
 * Manages keyboard hotkeys, hold-mouse-to-move pointer steering, touch movement
 * mask merging, visibility/blur safety resets, and `InputDeltaTracker` flushing.
 */
export class NullSwarmInputController {
  private readonly deps: NullSwarmInputControllerDeps;
  private readonly inputTracker = new InputDeltaTracker({
    heldMask: INPUT_MOVE_MASK,
    edgeMask: INPUT_EDGE_MASK,
  });

  private mouseSteerEnabled = readStoredMouseSteer();
  private keyMoveMask = 0;
  private touchMoveMask = 0;
  private mouseMoveMask = 0;
  private activeMousePointerId: number | null = null;
  private attached = false;

  public constructor(deps: NullSwarmInputControllerDeps) {
    this.deps = deps;
  }

  public isMouseSteerEnabled(): boolean {
    return this.mouseSteerEnabled;
  }

  public toggleMouseSteer(): boolean {
    this.mouseSteerEnabled = !this.mouseSteerEnabled;
    writeStoredMouseSteer(this.mouseSteerEnabled);
    if (!this.mouseSteerEnabled) {
      this.releaseMouseSteer();
    }
    return this.mouseSteerEnabled;
  }

  public setTouchMoveMask(moveMask: number): void {
    this.deps.unlockAudio();
    this.touchMoveMask = moveMask & INPUT_MOVE_MASK;
    this.syncHeldMoveMask();
  }

  public triggerDash(): void {
    this.inputTracker.triggerEdge(ACTION_DASH);
    this.flush();
  }

  public triggerReboot(): void {
    this.inputTracker.triggerEdge(ACTION_SYSTEM_REBOOT);
    this.flush();
  }

  public triggerDraftChoice(choice: 1 | 2 | 3): void {
    this.inputTracker.setEdgeField(
      ACTION_DRAFT_MASK,
      choice << ACTION_DRAFT_SHIFT,
    );
    this.flush();
  }

  public flush(): boolean {
    return flushNullSwarmInputDelta(this.inputTracker, {
      isCoopActive: this.deps.isCoopActive(),
      isInCoopLobby: this.deps.isInCoopLobby(),
      isCoopConnected: this.deps.isCoopConnected(),
      sendCoopInputByte: this.deps.onSendCoopInputByte,
      enqueueSoloInputByte: this.deps.onEnqueueSoloInputByte,
    });
  }

  public clearAllMoveInputs(): void {
    this.keyMoveMask = 0;
    this.touchMoveMask = 0;
    this.releaseMouseSteer();
    this.deps.resetTouchControls();
    this.inputTracker.setHeld(0);
    this.flush();
  }

  public resetTracker(): void {
    this.inputTracker.reset(0);
  }

  public resetForSession(): void {
    this.keyMoveMask = 0;
    this.touchMoveMask = 0;
    this.mouseMoveMask = 0;
    this.activeMousePointerId = null;
    this.deps.stageEl.removeAttribute('data-mouse-steering');
    this.inputTracker.reset(0);
    this.deps.resetTouchControls();
  }

  public attach(): void {
    if (this.attached) return;
    this.attached = true;
    window.addEventListener('pointerdown', this.onFirstPointerUnlock, {
      passive: true,
    });
    this.deps.stageEl.addEventListener('pointerdown', this.onStagePointerDown);
    this.deps.stageEl.addEventListener('pointermove', this.onStagePointerMove);
    this.deps.stageEl.addEventListener('pointerup', this.onStagePointerUp);
    this.deps.stageEl.addEventListener('pointercancel', this.onStagePointerUp);
    this.deps.stageEl.addEventListener(
      'lostpointercapture',
      this.onStagePointerUp,
    );
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  public dispose(): void {
    if (!this.attached) return;
    this.attached = false;
    window.removeEventListener('pointerdown', this.onFirstPointerUnlock);
    this.deps.stageEl.removeEventListener(
      'pointerdown',
      this.onStagePointerDown,
    );
    this.deps.stageEl.removeEventListener(
      'pointermove',
      this.onStagePointerMove,
    );
    this.deps.stageEl.removeEventListener('pointerup', this.onStagePointerUp);
    this.deps.stageEl.removeEventListener(
      'pointercancel',
      this.onStagePointerUp,
    );
    this.deps.stageEl.removeEventListener(
      'lostpointercapture',
      this.onStagePointerUp,
    );
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  private syncHeldMoveMask(): void {
    const combined = combineMoveMasks(
      this.keyMoveMask,
      this.touchMoveMask,
      this.mouseMoveMask,
    );
    this.inputTracker.setHeld(combined);
    this.flush();
  }

  private releaseMouseSteer(): void {
    if (this.activeMousePointerId !== null) {
      tryReleasePointerCapture(this.deps.stageEl, this.activeMousePointerId);
      this.activeMousePointerId = null;
    }
    this.deps.stageEl.removeAttribute('data-mouse-steering');
    if (this.mouseMoveMask !== 0) {
      this.mouseMoveMask = 0;
      this.syncHeldMoveMask();
    }
  }

  private readonly onFirstPointerUnlock = (): void => {
    this.deps.unlockAudio();
  };

  // Hold-mouse-to-move steering on the full-bleed arena stage
  private readonly onStagePointerDown = (evt: PointerEvent): void => {
    if (
      !this.mouseSteerEnabled ||
      evt.pointerType !== 'mouse' ||
      !isPrimaryPointerButton(evt) ||
      this.deps.isAnyModalOpen()
    ) {
      return;
    }
    this.deps.unlockAudio();
    this.activeMousePointerId = evt.pointerId;
    this.deps.stageEl.setAttribute('data-mouse-steering', 'true');
    trySetPointerCapture(this.deps.stageEl, evt.pointerId);
    this.mouseMoveMask = computeMouseSteerMoveMask(
      evt.clientX,
      evt.clientY,
      this.deps.stageEl.getBoundingClientRect(),
    );
    this.syncHeldMoveMask();
  };

  private readonly onStagePointerMove = (evt: PointerEvent): void => {
    if (this.activeMousePointerId !== evt.pointerId) return;
    if (this.deps.isAnyModalOpen() || (evt.buttons & 1) === 0) {
      this.releaseMouseSteer();
      return;
    }
    const nextMask = computeMouseSteerMoveMask(
      evt.clientX,
      evt.clientY,
      this.deps.stageEl.getBoundingClientRect(),
    );
    if (nextMask !== this.mouseMoveMask) {
      this.mouseMoveMask = nextMask;
      this.syncHeldMoveMask();
    }
  };

  private readonly onStagePointerUp = (evt: PointerEvent): void => {
    if (this.activeMousePointerId !== evt.pointerId) return;
    this.releaseMouseSteer();
  };

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      this.clearAllMoveInputs();
      if (!this.deps.isCoopActive() && !this.deps.isAnyModalOpen()) {
        this.deps.onOpenPauseMenu();
      }
    }
  };

  private readonly onKeyDown = (evt: KeyboardEvent): void => {
    this.deps.unlockAudio();

    const action = classifyNullSwarmHotkey({
      code: evt.code,
      repeat: evt.repeat,
      isEditableTarget: isEditableElement(evt.target),
      isAnyModalOpen: this.deps.isAnyModalOpen(),
      isBlockingModalOpen: this.deps.isBlockingModalOpen(),
      isSoloDraftOpen: this.deps.isSoloDraftOpen(),
      paused: this.deps.isPaused(),
    });

    switch (action.kind) {
      case 'none':
        return;
      case 'open_pause_menu':
        evt.preventDefault();
        evt.stopImmediatePropagation();
        this.deps.onOpenPauseMenu();
        return;
      case 'toggle_mute':
        evt.preventDefault();
        this.deps.onToggleMute();
        return;
      case 'draft_pick':
        evt.preventDefault();
        this.deps.onSubmitDraftPick(action.choice);
        return;
      case 'move':
        evt.preventDefault();
        this.keyMoveMask |= action.moveBit;
        this.syncHeldMoveMask();
        return;
      case 'dash':
        evt.preventDefault();
        this.triggerDash();
        return;
      case 'reboot':
        evt.preventDefault();
        this.triggerReboot();
        return;
      case 'toggle_pause':
        evt.preventDefault();
        this.deps.onTogglePause();
        return;
    }
  };

  private readonly onKeyUp = (evt: KeyboardEvent): void => {
    const moveBit = mapKeyToMoveBit(evt.code);
    if (moveBit !== 0) {
      this.keyMoveMask &= ~moveBit;
      this.syncHeldMoveMask();
    }
  };

  private readonly onWindowBlur = (): void => {
    this.clearAllMoveInputs();
  };
}
