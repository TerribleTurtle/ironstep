import { describe, expect, it } from 'vitest';
import { Q10_SCALE, Q10_SHIFT } from './types.ts';
import {
  COS_LUT_Q10,
  DIR8_DX,
  DIR8_DY,
  DIR8_STEP_COST,
  DIR8_VX_Q10,
  DIR8_VY_Q10,
  DIR_NONE,
  Q10_HALF,
  SIN_LUT_Q10,
  absInt,
  clampInt,
  cosQ10,
  distQ10,
  distSq,
  divQ10,
  isqrt,
  lerpQ10,
  mulQ10,
  q10ToIntTrunc,
  q10ToTile,
  scaleVecQ10,
  signInt,
  sinQ10,
  tileCenterQ10,
  toQ10,
} from './fixed.ts';

describe('fixed.ts Q10 fixed-point math', () => {
  it('matches Q10 scale constants and tile coordinate conversions', () => {
    expect(Q10_HALF).toBe(Q10_SCALE / 2);
    expect(toQ10(3)).toBe(3 * Q10_SCALE);
    expect(toQ10(-4)).toBe(-4 * Q10_SCALE);
    expect(tileCenterQ10(0)).toBe(512);
    expect(tileCenterQ10(5)).toBe(5 * 1024 + 512);
    expect(tileCenterQ10(-1)).toBe(-512);

    // Floor tile index for grid coordinates
    expect(q10ToTile(0)).toBe(0);
    expect(q10ToTile(1023)).toBe(0);
    expect(q10ToTile(1024)).toBe(1);
    expect(q10ToTile(-1)).toBe(-1);
    expect(q10ToTile(-1024)).toBe(-1);
    expect(q10ToTile(-1025)).toBe(-2);

    // Truncate-toward-zero conversion never produces -0
    expect(q10ToIntTrunc(1023)).toBe(0);
    expect(Object.is(q10ToIntTrunc(-1), 0)).toBe(true);
    expect(Object.is(q10ToIntTrunc(-1023), 0)).toBe(true);
    expect(q10ToIntTrunc(-1024)).toBe(-1);
    expect(q10ToIntTrunc(-2047)).toBe(-1);
    expect(q10ToIntTrunc(-2048)).toBe(-2);
  });

  it('rounds mulQ10 symmetrically toward zero for negative values (never raw floor shift)', () => {
    // Raw (-1 * 1) >> 10 === -1, whereas symmetric truncation gives 0
    expect(mulQ10(1, 1)).toBe(0);
    expect(Object.is(mulQ10(-1, 1), 0)).toBe(true);
    expect(Object.is(mulQ10(1, -1), 0)).toBe(true);
    expect(mulQ10(-1, -1)).toBe(0);

    // Velocity damping decay reaches 0 from negative side too
    expect(mulQ10(-3, 768)).toBe(-2);
    expect(mulQ10(-2, 768)).toBe(-1);
    expect(Object.is(mulQ10(-1, 768), 0)).toBe(true);
    expect(mulQ10(3, 768)).toBe(2);
    expect(mulQ10(2, 768)).toBe(1);
    expect(mulQ10(1, 768)).toBe(0);

    // Exact parity against BigInt truncation across positive/negative matrix
    const samples = [
      -100_000, -10_241, -1025, -1024, -1023, -513, -512, -511, -3, -1,
      0, 1, 3, 511, 512, 513, 1023, 1024, 1025, 10_241, 100_000,
    ];
    for (const a of samples) {
      for (const b of samples) {
        const expected = Number((BigInt(a) * BigInt(b)) / BigInt(Q10_SCALE));
        const actual = mulQ10(a, b);
        expect(actual).toBe(expected);
        expect(Object.is(actual, -0)).toBe(false);
        expect(mulQ10(-a, b)).toBe(-actual === 0 ? 0 : -actual);
      }
    }
  });

  it('rounds divQ10 symmetrically toward zero and throws on divide by zero', () => {
    expect(() => divQ10(1024, 0)).toThrow(RangeError);
    expect(() => divQ10(0, 0)).toThrow(RangeError);

    expect(divQ10(Q10_SCALE, Q10_SCALE)).toBe(Q10_SCALE);
    expect(divQ10(-Q10_SCALE, Q10_SCALE)).toBe(-Q10_SCALE);
    expect(divQ10(Q10_SCALE, -Q10_SCALE)).toBe(-Q10_SCALE);
    expect(divQ10(-Q10_SCALE, -Q10_SCALE)).toBe(Q10_SCALE);

    // Sub-unit negative quotient truncates toward 0 (no -0)
    expect(Object.is(divQ10(-1, 2048), 0)).toBe(true);
    expect(divQ10(-3, 2048)).toBe(-1);
    expect(divQ10(3, 2048)).toBe(1);

    // Exact BigInt parity across wide range
    const numerators = [-500_000, -4097, -1024, -17, -1, 0, 1, 17, 1024, 4097, 500_000];
    const denominators = [-200_000, -1025, -1024, -13, -3, -1, 1, 3, 13, 1024, 1025, 200_000];
    for (const a of numerators) {
      for (const b of denominators) {
        const expected = Number((BigInt(a) * BigInt(Q10_SCALE)) / BigInt(b));
        const actual = divQ10(a, b);
        expect(actual).toBe(expected);
        expect(Object.is(actual, -0)).toBe(false);
      }
    }
  });

  it('computes exact floor integer square root across 32-bit and 52-bit values', () => {
    expect(() => isqrt(-1)).toThrow(RangeError);
    expect(isqrt(0)).toBe(0);
    expect(isqrt(1)).toBe(1);
    expect(isqrt(2)).toBe(1);
    expect(isqrt(3)).toBe(1);
    expect(isqrt(4)).toBe(2);

    // Exhaustive check 0..5000
    for (let n = 0; n <= 5000; n++) {
      const r = isqrt(n);
      expect(r * r).toBeLessThanOrEqual(n);
      expect((r + 1) * (r + 1)).toBeGreaterThan(n);
    }

    // Large map distances (up to 1024 tiles in Q10 => dx^2 + dy^2 ~ 2.2e12)
    const largeCases = [
      0x7fffffff,
      0xffffffff,
      1_000_000_000_000,
      2_199_023_255_552, // 2 * (1024 * 1024)^2
      2_199_023_255_551,
      4_503_599_627_370_495, // 2^52 - 1
      Number.MAX_SAFE_INTEGER,
    ];
    for (const n of largeCases) {
      const r = isqrt(n);
      const bigR = BigInt(r);
      const bigN = BigInt(n);
      expect(bigR * bigR <= bigN).toBe(true);
      expect((bigR + 1n) * (bigR + 1n) > bigN).toBe(true);
    }

    // Rejects non-finite and > Number.MAX_SAFE_INTEGER inputs loudly
    expect(() => isqrt(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(() => isqrt(Number.MAX_VALUE)).toThrow(RangeError);
    expect(() => isqrt(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => isqrt(Number.NaN)).toThrow(RangeError);
  });

  it('provides accurate distance, vector scaling, clamping, and lerp helpers', () => {
    expect(distSq(3 * Q10_SCALE, 4 * Q10_SCALE)).toBe(25 * Q10_SCALE * Q10_SCALE);
    expect(distQ10(3 * Q10_SCALE, 4 * Q10_SCALE)).toBe(5 * Q10_SCALE);
    expect(distQ10(-3000, 4000)).toBe(5000);

    const out = new Int32Array(2);
    scaleVecQ10(3000, 4000, Q10_SCALE, out, 0);
    expect(out[0]).toBe(614); // trunc(3000 * 1024 / 5000) = 614
    expect(out[1]).toBe(819); // trunc(4000 * 1024 / 5000) = 819

    scaleVecQ10(0, 0, Q10_SCALE, out, 0);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(0);

    expect(clampInt(-5, 0, 10)).toBe(0);
    expect(clampInt(15, 0, 10)).toBe(10);
    expect(clampInt(7, 0, 10)).toBe(7);
    expect(absInt(-42)).toBe(42);
    expect(absInt(0)).toBe(0);
    expect(absInt(2147483647)).toBe(2147483647);
    expect(absInt(-2147483647)).toBe(2147483647);
    expect(absInt(-2147483648)).toBe(2147483647);
    expect(absInt(-2147483648) | 0).toBe(2147483647);
    expect(clampInt(absInt(-2147483648), 0, 1000)).toBe(1000);
    expect(signInt(-10)).toBe(-1);
    expect(signInt(0)).toBe(0);
    expect(signInt(10)).toBe(1);

    expect(lerpQ10(100, 500, 0)).toBe(100);
    expect(lerpQ10(100, 500, Q10_SCALE)).toBe(500);
    expect(lerpQ10(100, 500, Q10_HALF)).toBe(300);
    expect(lerpQ10(-200, -200, 333)).toBe(-200);
  });

  it('defines canonical 8-direction LUTs and accurate 256-step sin/cos LUTs', () => {
    expect(DIR_NONE).toBe(255);
    expect(Array.from(DIR8_DX)).toEqual([0, 1, 0, -1, 1, 1, -1, -1]);
    expect(Array.from(DIR8_DY)).toEqual([-1, 0, 1, 0, -1, 1, 1, -1]);
    expect(Array.from(DIR8_STEP_COST)).toEqual([10, 10, 10, 10, 14, 14, 14, 14]);
    expect(Array.from(DIR8_VX_Q10)).toEqual([0, 1024, 0, -1024, 724, 724, -724, -724]);
    expect(Array.from(DIR8_VY_Q10)).toEqual([-1024, 0, 1024, 0, -724, 724, 724, -724]);

    expect(SIN_LUT_Q10.length).toBe(256);
    expect(COS_LUT_Q10.length).toBe(256);
    expect(sinQ10(0)).toBe(0);
    expect(cosQ10(0)).toBe(1024);
    expect(sinQ10(64)).toBe(1024);
    expect(cosQ10(64)).toBe(0);
    expect(sinQ10(128)).toBe(0);
    expect(cosQ10(128)).toBe(-1024);
    expect(sinQ10(192)).toBe(-1024);
    expect(cosQ10(192)).toBe(0);

    // Wrapping negative and >255 angles, and unit-circle accuracy
    for (let a = -256; a < 512; a++) {
      const s = sinQ10(a);
      const c = cosQ10(a);
      const rad = ((a & 255) * 2 * Math.PI) / 256;
      expect(Math.abs(s - Math.round(Math.sin(rad) * Q10_SCALE))).toBeLessThanOrEqual(1);
      expect(Math.abs(c - Math.round(Math.cos(rad) * Q10_SCALE))).toBeLessThanOrEqual(1);
      expect(s).toBe(-sinQ10(-a) === 0 ? 0 : -sinQ10(-a));
      expect(c).toBe(cosQ10(-a));
    }

    // Sanity check Q10_SHIFT alignment
    expect(1 << Q10_SHIFT).toBe(Q10_SCALE);
  });
});
