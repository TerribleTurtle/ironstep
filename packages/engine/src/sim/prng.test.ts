import { describe, expect, it } from 'vitest';
import { Prng, deriveSeed } from './prng.ts';

describe('prng.ts deterministic xoshiro128**', () => {
  it('produces identical sequences for identical seeds including seed 0', () => {
    for (const seed of [0, 1, 42, 0xdeadbeef, -123456]) {
      const a = new Prng(seed);
      const b = new Prng(seed);
      expect(a.hash()).toBe(b.hash());

      for (let i = 0; i < 200; i++) {
        expect(a.nextU32()).toBe(b.nextU32());
      }
      expect(a.hash()).toBe(b.hash());
    }
  });

  it('produces distinct streams for different seeds and never gets stuck at zero', () => {
    const a = new Prng(0);
    const b = new Prng(1);
    const seqA = Array.from({ length: 16 }, () => a.nextU32());
    const seqB = Array.from({ length: 16 }, () => b.nextU32());
    expect(seqA).not.toEqual(seqB);
    expect(seqA.some((v) => v !== 0)).toBe(true);
  });

  it('supports exact state snapshot, restore, and clone parity', () => {
    const rng = new Prng(1337);
    for (let i = 0; i < 50; i++) {
      rng.nextU32();
    }

    const buf = new Uint32Array(6);
    rng.writeTo(buf, 1);
    const cloned = rng.clone();
    const restored = new Prng(999999);
    restored.readFrom(buf, 1);

    expect(restored.hash()).toBe(rng.hash());
    expect(cloned.hash()).toBe(rng.hash());

    for (let i = 0; i < 100; i++) {
      const expected = rng.nextU32();
      expect(cloned.nextU32()).toBe(expected);
      expect(restored.nextU32()).toBe(expected);
    }
  });

  it('rejects all-zero state corruption and invalid bounds', () => {
    const rng = new Prng(7);
    expect(() => rng.setState(0, 0, 0, 0)).toThrow(RangeError);
    expect(() => rng.nextInt(0)).toThrow(RangeError);
    expect(() => rng.nextInt(-5)).toThrow(RangeError);
    expect(() => rng.nextRange(10, 5)).toThrow(RangeError);
  });

  it('keeps nextInt, nextRange, nextQ10, nextSignedQ10, and chance within bounds', () => {
    const rng = new Prng(2026);
    const counts = new Int32Array(7);

    for (let i = 0; i < 7000; i++) {
      const v = rng.nextInt(7);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(7);
      counts[v] = (counts[v] ?? 0) + 1;
    }
    // Every bucket should be reasonably populated (~1000 each)
    for (let b = 0; b < 7; b++) {
      expect(counts[b]).toBeGreaterThan(800);
      expect(counts[b]).toBeLessThan(1200);
    }

    for (let i = 0; i < 500; i++) {
      const r = rng.nextRange(-10, 10);
      expect(r).toBeGreaterThanOrEqual(-10);
      expect(r).toBeLessThanOrEqual(10);

      const q = rng.nextQ10();
      expect(q).toBeGreaterThanOrEqual(0);
      expect(q).toBeLessThan(1024);

      const sq = rng.nextSignedQ10();
      expect(sq).toBeGreaterThanOrEqual(-1024);
      expect(sq).toBeLessThan(1024);
    }

    expect(rng.chance(0, 100)).toBe(false);
    expect(rng.chance(100, 100)).toBe(true);
  });

  it('derives deterministic, order-sensitive, domain-isolated uint32 substream seeds via deriveSeed', () => {
    const s1 = deriveSeed(1337, 'draft', 2, 1);
    const s2 = deriveSeed(1337, 'draft', 2, 1);
    expect(s1).toBe(s2);
    expect(Number.isInteger(s1) && s1 >= 0 && s1 <= 0xffffffff).toBe(true);

    // Default optional indices equal explicit 0
    expect(deriveSeed(1337, 0x44524146)).toBe(deriveSeed(1337, 0x44524146, 0, 0));
    expect(deriveSeed(1337, 0x44524146, 5)).toBe(deriveSeed(1337, 0x44524146, 5, 0));

    // Order-sensitive indices and domain tags
    expect(deriveSeed(1337, 'draft', 1, 2)).not.toBe(deriveSeed(1337, 'draft', 2, 1));
    expect(deriveSeed(1337, 'draft', 1, 1)).not.toBe(deriveSeed(1337, 'loot', 1, 1));
    expect(deriveSeed(1337, 0, 0, 0)).not.toBe(deriveSeed(1337, '', 0, 0));
    expect(deriveSeed(1337, 1, 0, 0)).not.toBe(deriveSeed(1338, 1, 0, 0));

    // Zero collisions across 512 adjacent (domain, indexA, indexB) tuples
    const seen = new Set<number>();
    for (let domain = 0; domain < 4; domain++) {
      for (let level = 0; level < 16; level++) {
        for (let slot = 0; slot < 8; slot++) {
          const derived = deriveSeed(42, domain, level, slot);
          expect(derived).toBeGreaterThanOrEqual(0);
          expect(derived).toBeLessThanOrEqual(0xffffffff);
          seen.add(derived);
        }
      }
    }
    expect(seen.size).toBe(4 * 16 * 8);

    // Substream isolation: advancing combat RNG does not alter derived draft stream
    const draftA = new Prng(deriveSeed(9001, 'draft', 3, 1));
    const combat = new Prng(deriveSeed(9001, 'combat', 3, 1));
    for (let i = 0; i < 100; i++) combat.nextU32();
    const draftB = new Prng(deriveSeed(9001, 'draft', 3, 1));
    for (let i = 0; i < 16; i++) {
      expect(draftA.nextU32()).toBe(draftB.nextU32());
    }
  });
});
