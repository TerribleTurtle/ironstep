import {
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
} from '../game/sim/config.ts';

export const TOUCH_STICK_DEADZONE_PX = 10 as const;
export const TOUCH_STICK_MAX_RADIUS_PX = 36 as const;
export const MOUSE_STEER_DEADZONE_PX = 18 as const;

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
  const k = keyMask & INPUT_MOVE_MASK;
  if (k !== 0) return k;
  const t = touchMask & INPUT_MOVE_MASK;
  if (t !== 0) return t;
  return mouseMask & INPUT_MOVE_MASK;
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
  const dist = Math.hypot(dxPx, dyPx);
  if (!Number.isFinite(dist) || dist < deadzonePx) {
    return 0;
  }
  // 8 equal 45-degree sectors centered on E, SE, S, SW, W, NW, N, NE
  const angle = Math.atan2(dyPx, dxPx); // [-PI, PI], 0 = right, PI/2 = down
  const sector = (Math.round(angle / (Math.PI / 4)) + 8) & 7;
  switch (sector) {
    case 0:
      return INPUT_RIGHT;
    case 1:
      return INPUT_RIGHT | INPUT_DOWN;
    case 2:
      return INPUT_DOWN;
    case 3:
      return INPUT_LEFT | INPUT_DOWN;
    case 4:
      return INPUT_LEFT;
    case 5:
      return INPUT_LEFT | INPUT_UP;
    case 6:
      return INPUT_UP;
    case 7:
      return INPUT_RIGHT | INPUT_UP;
    default:
      return 0;
  }
}

export interface TouchControlsCallbacks {
  readonly onMoveMaskChange: (moveMask: number) => void;
  readonly onDash: () => void;
  readonly onReboot: () => void;
}

/**
 * Responsive landscape-mobile touch controls:
 * - Bottom-left virtual cyber thumbstick mapping drag vectors into 8-way held bits
 * - Bottom-right tactile Dash & System Reboot action buttons (>= 48x48px)
 * - Zero scroll/zoom leakage (`touch-action: none; user-select: none`)
 */
export class TouchControls {
  public readonly rootEl: HTMLDivElement;
  private readonly stickPadEl: HTMLDivElement;
  private readonly stickKnobEl: HTMLDivElement;
  private readonly dashBtn: HTMLButtonElement;
  private readonly rebootBtn: HTMLButtonElement;
  private readonly callbacks: TouchControlsCallbacks;

  private activePointerId: number | null = null;
  private originX = 0;
  private originY = 0;
  private lastMoveMask = 0;

  public constructor(callbacks: TouchControlsCallbacks) {
    this.callbacks = callbacks;

    const root = document.createElement('div');
    root.className = 'ns-touch-controls';
    root.setAttribute('aria-label', 'Touch gameplay controls');

    // Bottom-left virtual thumbstick
    const stickPad = document.createElement('div');
    stickPad.className = 'ns-touch-stick';
    stickPad.setAttribute('role', 'group');
    stickPad.setAttribute('aria-label', 'Movement virtual stick');

    const stickRing = document.createElement('div');
    stickRing.className = 'ns-touch-stick-ring';
    const stickKnob = document.createElement('div');
    stickKnob.className = 'ns-touch-stick-knob';
    stickRing.appendChild(stickKnob);
    stickPad.appendChild(stickRing);

    stickPad.addEventListener('pointerdown', this.onStickPointerDown);
    stickPad.addEventListener('pointermove', this.onStickPointerMove);
    stickPad.addEventListener('pointerup', this.onStickPointerUp);
    stickPad.addEventListener('pointercancel', this.onStickPointerUp);
    stickPad.addEventListener('lostpointercapture', this.onStickPointerUp);

    // Bottom-right tactile action cluster
    const actionCluster = document.createElement('div');
    actionCluster.className = 'ns-touch-actions';

    const dashBtn = document.createElement('button');
    dashBtn.type = 'button';
    dashBtn.className = 'ns-touch-btn ns-touch-btn-dash';
    dashBtn.textContent = 'DASH';
    dashBtn.setAttribute('aria-label', 'Cyber Dash');
    dashBtn.addEventListener('pointerdown', (evt) => {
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
    this.activePointerId = null;
    this.stickKnobEl.style.transform = 'translate(0px, 0px)';
    if (this.lastMoveMask !== 0) {
      this.lastMoveMask = 0;
      this.callbacks.onMoveMaskChange(0);
    }
  }

  private readonly onStickPointerDown = (evt: PointerEvent): void => {
    if (this.activePointerId !== null) return;
    evt.preventDefault();
    this.activePointerId = evt.pointerId;
    try {
      this.stickPadEl.setPointerCapture(evt.pointerId);
    } catch {
      // Synthetic CDP events may not support capture
    }
    const rect = this.stickPadEl.getBoundingClientRect();
    this.originX = rect.left + rect.width * 0.5;
    this.originY = rect.top + rect.height * 0.5;
    this.updateStickFromPoint(evt.clientX, evt.clientY);
  };

  private readonly onStickPointerMove = (evt: PointerEvent): void => {
    if (this.activePointerId !== evt.pointerId) return;
    evt.preventDefault();
    this.updateStickFromPoint(evt.clientX, evt.clientY);
  };

  private readonly onStickPointerUp = (evt: PointerEvent): void => {
    if (this.activePointerId !== evt.pointerId) return;
    this.reset();
  };

  private updateStickFromPoint(clientX: number, clientY: number): void {
    const dx = clientX - this.originX;
    const dy = clientY - this.originY;
    const dist = Math.hypot(dx, dy);
    const maxR = TOUCH_STICK_MAX_RADIUS_PX;
    const clampedX = dist > maxR && dist > 0 ? (dx / dist) * maxR : dx;
    const clampedY = dist > maxR && dist > 0 ? (dy / dist) * maxR : dy;
    this.stickKnobEl.style.transform = `translate(${clampedX.toFixed(1)}px, ${clampedY.toFixed(1)}px)`;

    const nextMask = computeStickMoveMask(dx, dy);
    if (nextMask !== this.lastMoveMask) {
      this.lastMoveMask = nextMask;
      this.callbacks.onMoveMaskChange(nextMask);
    }
  }
}
