import {
  DEFAULT_STICK_DEADZONE_PX,
  DEFAULT_STICK_MAX_RADIUS_PX,
  beginVirtualStick,
  combineHeldMasks,
  createVirtualStickState,
  endVirtualStick,
  isPrimaryPointerButton,
  quantizeStickVector,
  tryReleasePointerCapture,
  trySetPointerCapture,
  updateVirtualStick,
} from '@terribleturtles/ironstep/runtime';
import type {
  CardinalMaskBits,
  VirtualStickBounds,
  VirtualStickConfig,
  VirtualStickState,
} from '@terribleturtles/ironstep/runtime';
import {
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
} from '../game/sim/config.ts';

export const TOUCH_STICK_DEADZONE_PX = DEFAULT_STICK_DEADZONE_PX;
export const TOUCH_STICK_MAX_RADIUS_PX = DEFAULT_STICK_MAX_RADIUS_PX;
export const MOUSE_STEER_DEADZONE_PX = 18 as const;

const NULLSWARM_STICK_BITS: CardinalMaskBits = {
  up: INPUT_UP,
  down: INPUT_DOWN,
  left: INPUT_LEFT,
  right: INPUT_RIGHT,
} as const;

const FLOATING_STICK_CONFIG: VirtualStickConfig = {
  mode: 'floating',
  maxRadiusPx: TOUCH_STICK_MAX_RADIUS_PX,
  deadzonePx: TOUCH_STICK_DEADZONE_PX,
  leashFollow: true,
  bits: NULLSWARM_STICK_BITS,
} as const;

const FLOATING_RING_INSET_PX = 36 as const;

export interface ViewportRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Pure 8-way hold-mouse-to-move quantization from pointer `(clientX, clientY)` relative
 * to the center of the arena canvas rect into Null Swarm's 4-bit movement mask.
 */
export function computeMouseSteerMoveMask(
  clientX: number,
  clientY: number,
  rect: ViewportRectLike,
  deadzonePx: number = MOUSE_STEER_DEADZONE_PX,
): number {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return 0;
  }
  const centerX = rect.left + rect.width * 0.5;
  const centerY = rect.top + rect.height * 0.5;
  return computeStickMoveMask(clientX - centerX, clientY - centerY, deadzonePx);
}

/**
 * Prioritize explicit keyboard steering, then virtual touch stick, then hold-mouse steering
 * so concurrent input sources never fight or leave opposite directional bits stuck.
 */
export function combineMoveMasks(
  keyMask: number,
  touchMask: number,
  mouseMask: number,
): number {
  return combineHeldMasks([keyMask, touchMask, mouseMask], INPUT_MOVE_MASK);
}

/**
 * Pure 8-way virtual thumbstick quantization from CSS pixel delta `(dx, dy)`
 * into Null Swarm's 4-bit movement bitmask (`INPUT_UP | INPUT_DOWN | INPUT_LEFT | INPUT_RIGHT`).
 * Returns `0` inside `deadzonePx` so idle touches emit zero input-delta commands.
 */
export function computeStickMoveMask(
  dxPx: number,
  dyPx: number,
  deadzonePx: number = TOUCH_STICK_DEADZONE_PX,
): number {
  return quantizeStickVector(dxPx, dyPx, deadzonePx, NULLSWARM_STICK_BITS).mask4;
}

export interface TouchControlsCallbacks {
  readonly onMoveMaskChange: (moveMask: number) => void;
  readonly onDash: () => void;
  readonly onReboot: () => void;
}

function computePadOriginBounds(rect: ViewportRectLike): VirtualStickBounds {
  const insetX = Math.min(FLOATING_RING_INSET_PX, rect.width * 0.5);
  const insetY = Math.min(FLOATING_RING_INSET_PX, rect.height * 0.5);
  return {
    minX: insetX,
    minY: insetY,
    maxX: Math.max(insetX, rect.width - insetX),
    maxY: Math.max(insetY, rect.height - insetY),
  };
}

/**
 * Responsive mobile touch controls supporting both portrait (`390x844`) and
 * dual-thumb landscape (`844x390`) play:
 * - Floating leash-follow virtual thumbstick (origin at touch-down, leash beyond `36 px`, `10 px` deadzone, idle hint)
 * - Tactile Dash & System Reboot action buttons (`>= 48x48 px`, primary-button guarded + keyboard accessible)
 * - Zero scroll/zoom/callout leakage (`touch-action: none; user-select: none`)
 */
export class TouchControls {
  public readonly rootEl: HTMLDivElement;
  private readonly stickPadEl: HTMLDivElement;
  private readonly stickRingEl: HTMLDivElement;
  private readonly stickKnobEl: HTMLDivElement;
  private readonly dashBtn: HTMLButtonElement;
  private readonly rebootBtn: HTMLButtonElement;
  private readonly callbacks: TouchControlsCallbacks;

  private stickState: VirtualStickState = createVirtualStickState();
  private lastMoveMask = 0;

  public constructor(callbacks: TouchControlsCallbacks) {
    this.callbacks = callbacks;

    const root = document.createElement('div');
    root.className = 'ns-touch-controls';
    root.setAttribute('aria-label', 'Touch gameplay controls');

    // Floating virtual thumbstick pad with subtle idle hint
    const stickPad = document.createElement('div');
    stickPad.className = 'ns-touch-stick';
    stickPad.setAttribute('role', 'group');
    stickPad.setAttribute('aria-label', 'Movement virtual stick');
    stickPad.setAttribute('data-active', 'false');

    const stickRing = document.createElement('div');
    stickRing.className = 'ns-touch-stick-ring';
    const stickKnob = document.createElement('div');
    stickKnob.className = 'ns-touch-stick-knob';
    stickRing.appendChild(stickKnob);
    stickPad.appendChild(stickRing);

    stickPad.addEventListener('pointerdown', this.onStickPointerDown);
    stickPad.addEventListener('pointermove', this.onStickPointerMove);
    stickPad.addEventListener('pointerup', this.onStickPointerEnd);
    stickPad.addEventListener('pointercancel', this.onStickPointerEnd);
    stickPad.addEventListener('lostpointercapture', this.onStickPointerEnd);

    // Tactile action cluster
    const actionCluster = document.createElement('div');
    actionCluster.className = 'ns-touch-actions';

    const dashBtn = document.createElement('button');
    dashBtn.type = 'button';
    dashBtn.className = 'ns-touch-btn ns-touch-btn-dash';
    dashBtn.textContent = 'DASH';
    dashBtn.setAttribute('aria-label', 'Cyber Dash');
    dashBtn.addEventListener('pointerdown', (evt) => {
      if (!isPrimaryPointerButton(evt)) return;
      evt.preventDefault();
      this.callbacks.onDash();
    });
    dashBtn.addEventListener('click', (evt) => {
      if (evt.detail === 0) {
        this.callbacks.onDash();
      }
    });

    const rebootBtn = document.createElement('button');
    rebootBtn.type = 'button';
    rebootBtn.className = 'ns-touch-btn ns-touch-btn-reboot';
    rebootBtn.textContent = 'REBOOT (2)';
    rebootBtn.setAttribute('aria-label', 'System Reboot');
    rebootBtn.addEventListener('pointerdown', (evt) => {
      if (!isPrimaryPointerButton(evt)) return;
      evt.preventDefault();
      this.callbacks.onReboot();
    });
    rebootBtn.addEventListener('click', (evt) => {
      if (evt.detail === 0) {
        this.callbacks.onReboot();
      }
    });

    actionCluster.append(dashBtn, rebootBtn);
    root.append(stickPad, actionCluster);

    this.rootEl = root;
    this.stickPadEl = stickPad;
    this.stickRingEl = stickRing;
    this.stickKnobEl = stickKnob;
    this.dashBtn = dashBtn;
    this.rebootBtn = rebootBtn;
  }

  public updateState(
    dashCooldownTicks: number,
    rebootCharges: number,
    isVictory: boolean,
  ): void {
    this.dashBtn.textContent = dashCooldownTicks > 0 ? 'DASH…' : 'DASH';
    this.dashBtn.setAttribute('data-ready', dashCooldownTicks === 0 ? 'true' : 'false');
    this.rebootBtn.textContent = isVictory
      ? 'ENDLESS'
      : `REBOOT (${rebootCharges})`;
    this.rebootBtn.disabled = !isVictory && rebootCharges <= 0;
  }

  public reset(): void {
    const activeId = this.stickState.pointerId;
    if (activeId !== null) {
      tryReleasePointerCapture(this.stickPadEl, activeId);
    }
    this.stickState = endVirtualStick(this.stickState);
    this.syncStickVisuals();
    if (this.lastMoveMask !== 0) {
      this.lastMoveMask = 0;
      this.callbacks.onMoveMaskChange(0);
    }
  }

  private readonly onStickPointerDown = (evt: PointerEvent): void => {
    if (!isPrimaryPointerButton(evt) || this.stickState.active) return;
    evt.preventDefault();
    const rect = this.stickPadEl.getBoundingClientRect();
    const localX = evt.clientX - rect.left;
    const localY = evt.clientY - rect.top;
    const bounds = computePadOriginBounds(rect);
    this.stickState = beginVirtualStick(
      this.stickState,
      evt.pointerId,
      localX,
      localY,
      FLOATING_STICK_CONFIG,
      bounds,
    );
    trySetPointerCapture(this.stickPadEl, evt.pointerId);
    this.syncStickVisuals();
    this.emitMaskIfChanged(this.stickState.mask4);
  };

  private readonly onStickPointerMove = (evt: PointerEvent): void => {
    if (!this.stickState.active || this.stickState.pointerId !== evt.pointerId) {
      return;
    }
    evt.preventDefault();
    const rect = this.stickPadEl.getBoundingClientRect();
    const localX = evt.clientX - rect.left;
    const localY = evt.clientY - rect.top;
    const bounds = computePadOriginBounds(rect);
    this.stickState = updateVirtualStick(
      this.stickState,
      evt.pointerId,
      localX,
      localY,
      FLOATING_STICK_CONFIG,
      bounds,
    );
    this.syncStickVisuals();
    this.emitMaskIfChanged(this.stickState.mask4);
  };

  private readonly onStickPointerEnd = (evt: PointerEvent): void => {
    if (this.stickState.pointerId !== evt.pointerId) return;
    this.reset();
  };

  private emitMaskIfChanged(nextMask: number): void {
    if (nextMask !== this.lastMoveMask) {
      this.lastMoveMask = nextMask;
      this.callbacks.onMoveMaskChange(nextMask);
    }
  }

  private syncStickVisuals(): void {
    if (this.stickState.active) {
      this.stickPadEl.setAttribute('data-active', 'true');
      this.stickRingEl.style.transform = `translate(${this.stickState.originX.toFixed(1)}px, ${this.stickState.originY.toFixed(1)}px) translate(-50%, -50%)`;
      this.stickKnobEl.style.transform = `translate(${this.stickState.knobX.toFixed(1)}px, ${this.stickState.knobY.toFixed(1)}px)`;
    } else {
      this.stickPadEl.setAttribute('data-active', 'false');
      this.stickRingEl.style.transform = '';
      this.stickKnobEl.style.transform = 'translate(0px, 0px)';
    }
  }
}
