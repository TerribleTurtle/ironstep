export const DEFAULT_STICK_DEADZONE_PX = 10 as const;
export const DEFAULT_STICK_MAX_RADIUS_PX = 36 as const;

export const CARDINAL_BIT_UP = 0x01 as const;
export const CARDINAL_BIT_DOWN = 0x02 as const;
export const CARDINAL_BIT_LEFT = 0x04 as const;
export const CARDINAL_BIT_RIGHT = 0x08 as const;
export const CARDINAL_MASK_ALL = 0x0f as const;

export type VirtualStickMode = 'floating' | 'fixed';

/** 8-way quantized direction sector (`-1` = neutral, `0..7` = E, SE, S, SW, W, NW, N, NE). */
export type VirtualStickDirection8 = -1 | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface CardinalMaskBits {
  readonly up: number;
  readonly down: number;
  readonly left: number;
  readonly right: number;
}

export const DEFAULT_CARDINAL_MASK_BITS: CardinalMaskBits = {
  up: CARDINAL_BIT_UP,
  down: CARDINAL_BIT_DOWN,
  left: CARDINAL_BIT_LEFT,
  right: CARDINAL_BIT_RIGHT,
} as const;

export interface VirtualStickConfig {
  readonly mode?: VirtualStickMode;
  readonly maxRadiusPx?: number;
  readonly deadzonePx?: number;
  readonly leashFollow?: boolean;
  readonly bits?: CardinalMaskBits;
}

export interface VirtualStickBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface VirtualStickQuantization {
  readonly sector8: VirtualStickDirection8;
  readonly mask4: number;
}

export interface VirtualStickState {
  readonly active: boolean;
  readonly pointerId: number | null;
  readonly originX: number;
  readonly originY: number;
  readonly knobX: number;
  readonly knobY: number;
  readonly normX: number;
  readonly normY: number;
  readonly magnitude: number;
  readonly sector8: VirtualStickDirection8;
  readonly mask4: number;
}

function clampCoord(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (min > max) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clampOriginX(x: number, bounds: VirtualStickBounds | undefined): number {
  if (bounds === undefined) return x;
  return clampCoord(x, bounds.minX, bounds.maxX);
}

function clampOriginY(y: number, bounds: VirtualStickBounds | undefined): number {
  if (bounds === undefined) return y;
  return clampCoord(y, bounds.minY, bounds.maxY);
}

function resolveMaxRadius(config: VirtualStickConfig | undefined): number {
  const raw = config?.maxRadiusPx ?? DEFAULT_STICK_MAX_RADIUS_PX;
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STICK_MAX_RADIUS_PX;
}

function resolveDeadzone(config: VirtualStickConfig | undefined): number {
  const raw = config?.deadzonePx ?? DEFAULT_STICK_DEADZONE_PX;
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_STICK_DEADZONE_PX;
}

/** Create an idle, centered virtual stick state. */
export function createVirtualStickState(originX = 0, originY = 0): VirtualStickState {
  return {
    active: false,
    pointerId: null,
    originX: Number.isFinite(originX) ? originX : 0,
    originY: Number.isFinite(originY) ? originY : 0,
    knobX: 0,
    knobY: 0,
    normX: 0,
    normY: 0,
    magnitude: 0,
    sector8: -1,
    mask4: 0,
  };
}

/**
 * Quantize a 2D pixel delta `(dxPx, dyPx)` into an 8-way sector (`0..7` E..NE)
 * and a 4-bit cardinal mask. Returns `{ sector8: -1, mask4: 0 }` inside `deadzonePx`.
 */
export function quantizeStickVector(
  dxPx: number,
  dyPx: number,
  deadzonePx: number = DEFAULT_STICK_DEADZONE_PX,
  bits: CardinalMaskBits = DEFAULT_CARDINAL_MASK_BITS,
): VirtualStickQuantization {
  const dist = Math.hypot(dxPx, dyPx);
  const safeDeadzone = Number.isFinite(deadzonePx) && deadzonePx >= 0 ? deadzonePx : 0;
  if (!Number.isFinite(dist) || dist < safeDeadzone || dist === 0) {
    return { sector8: -1, mask4: 0 };
  }

  const angle = Math.atan2(dyPx, dxPx);
  const sector = (Math.round(angle / (Math.PI / 4)) + 8) & 7;
  switch (sector) {
    case 0:
      return { sector8: 0, mask4: bits.right };
    case 1:
      return { sector8: 1, mask4: bits.right | bits.down };
    case 2:
      return { sector8: 2, mask4: bits.down };
    case 3:
      return { sector8: 3, mask4: bits.left | bits.down };
    case 4:
      return { sector8: 4, mask4: bits.left };
    case 5:
      return { sector8: 5, mask4: bits.left | bits.up };
    case 6:
      return { sector8: 6, mask4: bits.up };
    case 7:
      return { sector8: 7, mask4: bits.right | bits.up };
    default:
      return { sector8: -1, mask4: 0 };
  }
}

function evaluateStickDisplacement(
  pointerId: number,
  originX: number,
  originY: number,
  x: number,
  y: number,
  maxRadiusPx: number,
  deadzonePx: number,
  leashFollow: boolean,
  bits: CardinalMaskBits,
  originBounds: VirtualStickBounds | undefined,
): VirtualStickState {
  let nextOriginX = originX;
  let nextOriginY = originY;
  let dx = x - nextOriginX;
  let dy = y - nextOriginY;
  let dist = Math.hypot(dx, dy);

  if (leashFollow && dist > maxRadiusPx && dist > 0) {
    const scale = maxRadiusPx / dist;
    nextOriginX = clampOriginX(x - dx * scale, originBounds);
    nextOriginY = clampOriginY(y - dy * scale, originBounds);
    dx = x - nextOriginX;
    dy = y - nextOriginY;
    dist = Math.hypot(dx, dy);
  }

  const clampedScale = dist > maxRadiusPx && dist > 0 ? maxRadiusPx / dist : 1;
  const knobX = dx * clampedScale;
  const knobY = dy * clampedScale;

  if (!Number.isFinite(dist) || dist < deadzonePx || dist === 0) {
    return {
      active: true,
      pointerId,
      originX: nextOriginX,
      originY: nextOriginY,
      knobX,
      knobY,
      normX: 0,
      normY: 0,
      magnitude: 0,
      sector8: -1,
      mask4: 0,
    };
  }

  const clampedDist = dist > maxRadiusPx ? maxRadiusPx : dist;
  const magnitude = maxRadiusPx > 0 ? clampedDist / maxRadiusPx : 1;
  const normX = maxRadiusPx > 0 ? knobX / maxRadiusPx : 0;
  const normY = maxRadiusPx > 0 ? knobY / maxRadiusPx : 0;
  const quantized = quantizeStickVector(dx, dy, deadzonePx, bits);

  return {
    active: true,
    pointerId,
    originX: nextOriginX,
    originY: nextOriginY,
    knobX,
    knobY,
    normX,
    normY,
    magnitude,
    sector8: quantized.sector8,
    mask4: quantized.mask4,
  };
}

/**
 * Activate the virtual stick on pointer-down.
 * In `'floating'` mode (default), the stick origin anchors at the touch-down point
 * (clamped to `originBounds` when supplied). In `'fixed'` mode, the existing origin
 * is preserved and displacement is evaluated immediately.
 */
export function beginVirtualStick(
  state: VirtualStickState,
  pointerId: number,
  x: number,
  y: number,
  config?: VirtualStickConfig,
  originBounds?: VirtualStickBounds,
): VirtualStickState {
  if (state.active || !Number.isFinite(x) || !Number.isFinite(y)) {
    return state;
  }
  const mode: VirtualStickMode = config?.mode ?? 'floating';
  const maxRadiusPx = resolveMaxRadius(config);
  const deadzonePx = resolveDeadzone(config);
  const leashFollow = config?.leashFollow ?? mode === 'floating';
  const bits = config?.bits ?? DEFAULT_CARDINAL_MASK_BITS;

  const originX =
    mode === 'floating' ? clampOriginX(x, originBounds) : state.originX;
  const originY =
    mode === 'floating' ? clampOriginY(y, originBounds) : state.originY;

  return evaluateStickDisplacement(
    pointerId,
    originX,
    originY,
    x,
    y,
    maxRadiusPx,
    deadzonePx,
    leashFollow,
    bits,
    originBounds,
  );
}

/** Update an active virtual stick from a pointer-move coordinate. */
export function updateVirtualStick(
  state: VirtualStickState,
  pointerId: number,
  x: number,
  y: number,
  config?: VirtualStickConfig,
  originBounds?: VirtualStickBounds,
): VirtualStickState {
  if (
    !state.active ||
    state.pointerId !== pointerId ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return state;
  }
  const mode: VirtualStickMode = config?.mode ?? 'floating';
  const maxRadiusPx = resolveMaxRadius(config);
  const deadzonePx = resolveDeadzone(config);
  const leashFollow = config?.leashFollow ?? mode === 'floating';
  const bits = config?.bits ?? DEFAULT_CARDINAL_MASK_BITS;

  return evaluateStickDisplacement(
    pointerId,
    state.originX,
    state.originY,
    x,
    y,
    maxRadiusPx,
    deadzonePx,
    leashFollow,
    bits,
    originBounds,
  );
}

/** Release an active virtual stick on pointer-up, cancel, or lostpointercapture. */
export function endVirtualStick(
  state: VirtualStickState,
  pointerId?: number,
  resetOrigin?: { readonly x: number; readonly y: number },
): VirtualStickState {
  if (pointerId !== undefined && state.pointerId !== pointerId) {
    return state;
  }
  const nextOriginX = resetOrigin !== undefined ? resetOrigin.x : state.originX;
  const nextOriginY = resetOrigin !== undefined ? resetOrigin.y : state.originY;
  return createVirtualStickState(nextOriginX, nextOriginY);
}

/**
 * Combine multiple priority-ordered held input bitmasks (e.g. keyboard > touch > mouse)
 * so concurrent input sources never fight or leave opposite bits latched.
 */
export function combineHeldMasks(
  masks: readonly number[],
  validBitMask: number = CARDINAL_MASK_ALL,
): number {
  const valid = validBitMask | 0;
  for (let i = 0; i < masks.length; i++) {
    const raw = masks[i];
    if (raw === undefined) continue;
    const masked = (raw | 0) & valid;
    if (masked !== 0) {
      return masked;
    }
  }
  return 0;
}
