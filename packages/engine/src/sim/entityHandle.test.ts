import { describe, expect, it } from 'vitest';
import {
  ENTITY_HANDLE_GEN_MASK,
  ENTITY_HANDLE_SLOT_MASK,
  MAX_ENTITY_HANDLE_GEN,
  MAX_ENTITY_HANDLE_SLOT,
  NULL_ENTITY_HANDLE,
  isHandleAlive,
  isNullEntityHandle,
  nextHandleGen,
  packEntityHandle,
  unpackHandleGen,
  unpackHandleSlot,
} from './entityHandle.ts';

describe('entityHandle.ts generational u32 handles', () => {
  it('defines NULL_ENTITY_HANDLE as 0 and recognizes null handles', () => {
    expect(NULL_ENTITY_HANDLE).toBe(0);
    expect(ENTITY_HANDLE_SLOT_MASK).toBe(0xffff);
    expect(ENTITY_HANDLE_GEN_MASK).toBe(0xffff);
    expect(isNullEntityHandle(NULL_ENTITY_HANDLE)).toBe(true);
    expect(unpackHandleSlot(NULL_ENTITY_HANDLE)).toBe(0);
    expect(unpackHandleGen(NULL_ENTITY_HANDLE)).toBe(0);
  });

  it('packs and unpacks (slot, gen) losslessly as unsigned u32 values', () => {
    const cases: readonly (readonly [number, number])[] = [
      [0, 1],
      [1, 1],
      [42, 7],
      [2047, 512],
      [MAX_ENTITY_HANDLE_SLOT, 1],
      [0, MAX_ENTITY_HANDLE_GEN],
      [MAX_ENTITY_HANDLE_SLOT, MAX_ENTITY_HANDLE_GEN],
    ];

    const buf = new Uint32Array(cases.length);
    for (let i = 0; i < cases.length; i++) {
      const pair = cases[i];
      if (pair === undefined) continue;
      const [slot, gen] = pair;
      const handle = packEntityHandle(slot, gen);
      expect(handle).not.toBe(NULL_ENTITY_HANDLE);
      expect(isNullEntityHandle(handle)).toBe(false);
      expect(handle).toBeGreaterThan(0);
      expect(handle).toBeLessThanOrEqual(0xffffffff);
      buf[i] = handle;
      expect(buf[i]).toBe(handle);
      expect(unpackHandleSlot(handle)).toBe(slot);
      expect(unpackHandleGen(handle)).toBe(gen);
    }
  });

  it('rejects out-of-range slots, gen === 0, and non-integers', () => {
    expect(() => packEntityHandle(-1, 1)).toThrow(RangeError);
    expect(() => packEntityHandle(MAX_ENTITY_HANDLE_SLOT + 1, 1)).toThrow(RangeError);
    expect(() => packEntityHandle(1.5, 1)).toThrow(RangeError);
    expect(() => packEntityHandle(0, 0)).toThrow(RangeError);
    expect(() => packEntityHandle(0, -1)).toThrow(RangeError);
    expect(() => packEntityHandle(0, MAX_ENTITY_HANDLE_GEN + 1)).toThrow(RangeError);
    expect(() => packEntityHandle(0, 2.25)).toThrow(RangeError);
  });

  it('wraps nextHandleGen safely over 1..0xffff without ever returning 0', () => {
    expect(nextHandleGen(0)).toBe(1);
    expect(nextHandleGen(1)).toBe(2);
    expect(nextHandleGen(MAX_ENTITY_HANDLE_GEN - 1)).toBe(MAX_ENTITY_HANDLE_GEN);
    expect(nextHandleGen(MAX_ENTITY_HANDLE_GEN)).toBe(1);
    expect(() => nextHandleGen(-1)).toThrow(RangeError);
    expect(() => nextHandleGen(MAX_ENTITY_HANDLE_GEN + 1)).toThrow(RangeError);
  });

  it('detects live vs stale and out-of-bounds handles via isHandleAlive', () => {
    const gens = new Uint16Array(8);
    gens[3] = 1;
    const h1 = packEntityHandle(3, 1);

    expect(isHandleAlive(NULL_ENTITY_HANDLE, gens)).toBe(false);
    expect(isHandleAlive(h1, gens)).toBe(true);

    // Recycling slot 3 bumps generation -> old handle becomes stale immediately
    gens[3] = nextHandleGen(gens[3] ?? 0);
    expect(isHandleAlive(h1, gens)).toBe(false);
    const h2 = packEntityHandle(3, gens[3] ?? 1);
    expect(isHandleAlive(h2, gens)).toBe(true);

    // Out-of-bounds slot is never alive
    const oob = packEntityHandle(8, 1);
    expect(isHandleAlive(oob, gens)).toBe(false);
  });
});
