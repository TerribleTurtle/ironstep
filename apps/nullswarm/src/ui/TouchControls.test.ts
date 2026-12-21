import { describe, expect, it } from 'vitest';
import {
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
} from '../game/sim/config.ts';
import { TOUCH_STICK_DEADZONE_PX, computeStickMoveMask } from './TouchControls.ts';

describe('TouchControls 8-way virtual stick quantization', () => {
  it('returns 0 inside deadzone and maps all 8 directions cleanly', () => {
    expect(computeStickMoveMask(0, 0)).toBe(0);
    expect(computeStickMoveMask(TOUCH_STICK_DEADZONE_PX - 1, 0)).toBe(0);
    expect(computeStickMoveMask(0, -(TOUCH_STICK_DEADZONE_PX - 1))).toBe(0);

    expect(computeStickMoveMask(30, 0)).toBe(INPUT_RIGHT);
    expect(computeStickMoveMask(30, 30)).toBe(INPUT_RIGHT | INPUT_DOWN);
    expect(computeStickMoveMask(0, 30)).toBe(INPUT_DOWN);
    expect(computeStickMoveMask(-30, 30)).toBe(INPUT_LEFT | INPUT_DOWN);
    expect(computeStickMoveMask(-30, 0)).toBe(INPUT_LEFT);
    expect(computeStickMoveMask(-30, -30)).toBe(INPUT_LEFT | INPUT_UP);
    expect(computeStickMoveMask(0, -30)).toBe(INPUT_UP);
    expect(computeStickMoveMask(30, -30)).toBe(INPUT_RIGHT | INPUT_UP);
  });
});
