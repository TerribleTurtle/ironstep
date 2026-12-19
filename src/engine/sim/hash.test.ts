import { describe, expect, it } from 'vitest';
import {
  FNV1A_OFFSET_BASIS,
  combineSubsystemHashes,
  firstDivergingSubsystem,
  fnv1aBytes,
  fnv1aI32,
  fnv1aI32Array,
  fnv1aU16,
  fnv1aU16Array,
  fnv1aU32,
  fnv1aU32Array,
  fnv1aU8,
  hashesEqual,
} from './hash.ts';

describe('hash.ts 32-bit FNV-1a subsystem hashing', () => {
  it('matches official 32-bit FNV-1a test vectors', () => {
    const enc = new TextEncoder();
    expect(fnv1aBytes(enc.encode(''))).toBe(0x811c9dc5);
    expect(fnv1aBytes(enc.encode('a'))).toBe(0xe40c292c);
    expect(fnv1aBytes(enc.encode('foobar'))).toBe(0xbf9cf968);
  });

  it('hashes scalar and typed arrays identically in canonical little-endian byte order', () => {
    const i32 = new Int32Array([-1, 0, 1024, 0x12345678, -0x7fffffff]);
    let scalarI32 = FNV1A_OFFSET_BASIS;
    for (let i = 0; i < i32.length; i++) {
      scalarI32 = fnv1aI32(scalarI32, i32[i] ?? 0);
    }
    expect(fnv1aI32Array(i32)).toBe(scalarI32);

    // Match explicit little-endian byte stream
    const leBytes = new Uint8Array(i32.length * 4);
    const dv = new DataView(leBytes.buffer);
    for (let i = 0; i < i32.length; i++) {
      dv.setInt32(i * 4, i32[i] ?? 0, true);
    }
    expect(fnv1aI32Array(i32)).toBe(fnv1aBytes(leBytes));

    const u16 = new Uint16Array([0, 1, 255, 256, 65535]);
    let scalarU16 = FNV1A_OFFSET_BASIS;
    for (let i = 0; i < u16.length; i++) {
      scalarU16 = fnv1aU16(scalarU16, u16[i] ?? 0);
    }
    expect(fnv1aU16Array(u16)).toBe(scalarU16);

    const u32 = new Uint32Array([0, 1, 0x80000000, 0xffffffff]);
    let scalarU32 = FNV1A_OFFSET_BASIS;
    for (let i = 0; i < u32.length; i++) {
      scalarU32 = fnv1aU32(scalarU32, u32[i] ?? 0);
    }
    expect(fnv1aU32Array(u32)).toBe(scalarU32);

    // Prefix slicing only hashes the first `count` active items
    expect(fnv1aI32Array(i32, 3)).toBe(fnv1aI32Array(i32.subarray(0, 3)));
    expect(fnv1aU8(FNV1A_OFFSET_BASIS, 0x61)).toBe(0xe40c292c);
  });

  it('combines subsystem hashes into a deterministic unsigned root and pinpoints divergence', () => {
    const base = combineSubsystemHashes({
      units: 0x11111111,
      buildings: 0x22222222,
      economy: 0x33333333,
      rng: 0x44444444,
      flow: 0x55555555,
    });
    const same = combineSubsystemHashes({
      units: 0x11111111,
      buildings: 0x22222222,
      economy: 0x33333333,
      rng: 0x44444444,
      flow: 0x55555555,
    });

    expect(base.root).toBe(same.root);
    expect(base.root).toBeGreaterThanOrEqual(0);
    expect(base.root).toBeLessThanOrEqual(0xffffffff);
    expect(hashesEqual(base, same)).toBe(true);
    expect(firstDivergingSubsystem(base, same)).toBeNull();

    // Changing any single subsystem changes root and reports exact subsystem
    const diffEconomy = combineSubsystemHashes({
      units: base.units,
      buildings: base.buildings,
      economy: (base.economy + 1) >>> 0,
      rng: base.rng,
      flow: base.flow,
    });
    expect(diffEconomy.root).not.toBe(base.root);
    expect(hashesEqual(base, diffEconomy)).toBe(false);
    expect(firstDivergingSubsystem(base, diffEconomy)).toBe('economy');
  });
});
