import { Q10_SCALE, Q10_SHIFT } from './types.ts';

export const Q10_HALF = 512 as const;
export const DIR_NONE = 255 as const;

/**
 * Fixed 8-neighbor traversal order: N, E, S, W, NE, SE, SW, NW.
 * Opposite direction for any index d in 0..7 is (d ^ 2).
 */
export const DIR8_DX: Int8Array = new Int8Array([0, 1, 0, -1, 1, 1, -1, -1]);
export const DIR8_DY: Int8Array = new Int8Array([-1, 0, 1, 0, -1, 1, 1, -1]);
export const DIR8_STEP_COST: Uint8Array = new Uint8Array([10, 10, 10, 10, 14, 14, 14, 14]);
export const DIR8_VX_Q10: Int16Array = new Int16Array([0, 1024, 0, -1024, 724, 724, -724, -724]);
export const DIR8_VY_Q10: Int16Array = new Int16Array([-1024, 0, 1024, 0, -724, 724, 724, -724]);

/**
 * Precomputed quarter-wave Q10 sine values for angles 0..64 (0..90 degrees).
 * Expanded into 256-entry tables using exact integer symmetry.
 */
const QUARTER_SIN_Q10 = new Int16Array([
  0, 25, 50, 75, 100, 125, 150, 175, 200, 224, 249, 273, 297, 321, 345, 369,
  392, 415, 438, 460, 483, 505, 526, 548, 569, 590, 610, 630, 650, 669, 688, 706,
  724, 742, 759, 775, 792, 807, 822, 837, 851, 865, 878, 891, 903, 915, 926, 936,
  946, 955, 964, 972, 980, 987, 993, 999, 1004, 1009, 1013, 1016, 1019, 1021, 1023, 1024,
  1024,
]);

function buildSinLut(): Int16Array {
  const lut = new Int16Array(256);
  for (let i = 0; i < 64; i++) {
    const v = QUARTER_SIN_Q10[i] ?? 0;
    const rev = QUARTER_SIN_Q10[64 - i] ?? 0;
    lut[i] = v;
    lut[64 + i] = rev;
    lut[128 + i] = -v;
    lut[192 + i] = -rev;
  }
  return lut;
}

export const SIN_LUT_Q10: Int16Array = buildSinLut();

function buildCosLut(): Int16Array {
  const lut = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    lut[i] = SIN_LUT_Q10[(i + 64) & 255] ?? 0;
  }
  return lut;
}

export const COS_LUT_Q10: Int16Array = buildCosLut();

/** Convert an integer tile count into Q10 sub-units. */
export function toQ10(tiles: number): number {
  return Math.imul(tiles | 0, Q10_SCALE);
}

/** Return the Q10 center coordinate of a tile index. */
export function tileCenterQ10(tile: number): number {
  return (((tile | 0) << Q10_SHIFT) + Q10_HALF) | 0;
}

/** Convert a Q10 coordinate into its floor tile index (tile 0 covers [0, 1023]). */
export function q10ToTile(q10: number): number {
  return (q10 | 0) >> Q10_SHIFT;
}

/** Convert a Q10 value into an integer truncated symmetrically toward zero. */
export function q10ToIntTrunc(q10: number): number {
  return Math.trunc((q10 | 0) / Q10_SCALE) | 0;
}

/**
 * Signed Q10 fixed-point multiplication with symmetric truncation toward zero:
 * mulQ10(-a, b) === -mulQ10(a, b) and never produces -0.
 */
export function mulQ10(a: number, b: number): number {
  const prod = (a | 0) * (b | 0);
  return Math.trunc(prod / Q10_SCALE) | 0;
}

/**
 * Signed Q10 fixed-point division with symmetric truncation toward zero:
 * divQ10(-a, b) === -divQ10(a, b). Throws RangeError if divisor is zero.
 */
export function divQ10(a: number, b: number): number {
  const denom = b | 0;
  if (denom === 0) {
    throw new RangeError('divQ10: division by zero');
  }
  const num = (a | 0) * Q10_SCALE;
  return Math.trunc(num / denom) | 0;
}

/** Clamp an integer to [min, max]. */
export function clampInt(value: number, min: number, max: number): number {
  const v = value | 0;
  const lo = min | 0;
  const hi = max | 0;
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

const INT32_MIN = -2147483648 as const;
const INT32_MAX = 2147483647 as const;

/** Saturating 32-bit signed integer absolute value (clamps INT32_MIN to INT32_MAX). */
export function absInt(value: number): number {
  const v = value | 0;
  if (v === INT32_MIN) {
    return INT32_MAX;
  }
  return v < 0 ? (-v) | 0 : v;
}

/** Integer sign (-1, 0, or 1). */
export function signInt(value: number): number {
  const v = value | 0;
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/**
 * Exact integer floor square root via Newton-Raphson for non-negative integers
 * up to Number.MAX_SAFE_INTEGER (2^53 - 1, covering squared Q10 distances across 1024x1024 maps).
 */
export function isqrt(n: number): number {
  if (n < 0 || !Number.isFinite(n) || n > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(
      'isqrt requires a finite non-negative integer <= Number.MAX_SAFE_INTEGER',
    );
  }
  const value = Math.floor(n);
  if (value === 0) return 0;
  if (value < 4) return 1;

  let bits: number;
  if (value <= 0xffffffff) {
    bits = 32 - Math.clz32(value >>> 0);
  } else {
    const hi = Math.floor(value / 0x100000000);
    bits = 32 + (32 - Math.clz32(hi >>> 0));
  }

  let x = 1 << ((bits + 1) >> 1);
  for (;;) {
    const next = Math.floor((x + Math.floor(value / x)) / 2);
    if (next >= x) {
      return x;
    }
    x = next;
  }
}

/** Exact integer squared Euclidean distance for Q10 deltas (up to 2^53 - 1). */
export function distSq(dx: number, dy: number): number {
  const ix = dx | 0;
  const iy = dy | 0;
  return ix * ix + iy * iy;
}

/** Integer Euclidean distance in Q10 sub-units. */
export function distQ10(dx: number, dy: number): number {
  return isqrt(distSq(dx, dy));
}

/**
 * Scale vector (dx, dy) to integer length `targetLen`, writing into `out[outOffset..outOffset+1]`.
 * Writes (0, 0) when input vector is zero.
 */
export function scaleVecQ10(
  dx: number,
  dy: number,
  targetLen: number,
  out: Int32Array,
  outOffset = 0,
): void {
  const ix = dx | 0;
  const iy = dy | 0;
  if (ix === 0 && iy === 0) {
    out[outOffset] = 0;
    out[outOffset + 1] = 0;
    return;
  }
  const len = isqrt(ix * ix + iy * iy);
  if (len === 0) {
    out[outOffset] = 0;
    out[outOffset + 1] = 0;
    return;
  }
  const scale = targetLen | 0;
  out[outOffset] = Math.trunc((ix * scale) / len) | 0;
  out[outOffset + 1] = Math.trunc((iy * scale) / len) | 0;
}

/** Linear blend in Q10 (tQ10 in [0..1024]). Preserves fixed point when a === b. */
export function lerpQ10(a: number, b: number, tQ10: number): number {
  const ia = a | 0;
  const ib = b | 0;
  return (ia + mulQ10((ib - ia) | 0, tQ10)) | 0;
}

/** Lookup Q10 sine value for 256-step angle (wraps mod 256). */
export function sinQ10(angle256: number): number {
  return SIN_LUT_Q10[angle256 & 255] ?? 0;
}

/** Lookup Q10 cosine value for 256-step angle (wraps mod 256). */
export function cosQ10(angle256: number): number {
  return COS_LUT_Q10[angle256 & 255] ?? 0;
}
