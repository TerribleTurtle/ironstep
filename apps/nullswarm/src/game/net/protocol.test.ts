import { describe, expect, it } from 'vitest';
import {
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
} from '../sim/config.ts';
import { parseJoinRoomRequest } from './protocol.ts';

describe('parseJoinRoomRequest (Null Swarm stageLayout & playerCount validation)', () => {
  it('omits stageLayout when not provided', () => {
    const parsed = parseJoinRoomRequest({ playerCount: 2, displayName: 'Host' });
    expect(parsed.playerCount).toBe(2);
    expect(parsed.displayName).toBe('Host');
    expect('stageLayout' in parsed).toBe(false);
  });

  it('accepts all four valid StageLayoutId values (0..3)', () => {
    for (const stageLayout of [
      STAGE_LAYOUT_RANDOM,
      STAGE_LAYOUT_CORRIDOR_H,
      STAGE_LAYOUT_CORRIDOR_V,
      STAGE_LAYOUT_OPEN_FIELD,
    ]) {
      const parsed = parseJoinRoomRequest({ playerCount: 3, stageLayout });
      expect(parsed.playerCount).toBe(3);
      expect(parsed.stageLayout).toBe(stageLayout);
    }
  });

  it('rejects out-of-range, non-integer, and non-numeric stageLayout values with RangeError', () => {
    for (const bad of [99, -1, 4, 1.5, Number.NaN, '2', null, true, {}]) {
      expect(() =>
        parseJoinRoomRequest({ playerCount: 2, stageLayout: bad }),
      ).toThrow(RangeError);
    }
  });

  it('still rejects invalid playerCount bounds with RangeError', () => {
    expect(() => parseJoinRoomRequest({ playerCount: 0 })).toThrow(RangeError);
    expect(() => parseJoinRoomRequest({ playerCount: 5 })).toThrow(RangeError);
  });
});
