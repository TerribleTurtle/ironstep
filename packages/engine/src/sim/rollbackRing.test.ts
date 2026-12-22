import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ROLLBACK_INITIAL_SLOT_BYTES,
  DEFAULT_ROLLBACK_RING_CAPACITY,
  RollbackSnapshotRing,
  createStateDigest,
  digestsEqual,
} from './index.ts';
import type { RollbackSnapshotSim, StateDigest } from './index.ts';

class FakeInPlaceSim implements RollbackSnapshotSim {
  public value = 0;
  public serializeCalls = 0;
  public serializeIntoCalls = 0;
  public deserializeCalls = 0;
  public deserializeInPlaceCalls = 0;
  public readonly maxBytes: number;
  public readonly useZeroGcHooks: boolean;

  public constructor(maxBytes = 16, useZeroGcHooks = true) {
    this.maxBytes = maxBytes;
    this.useZeroGcHooks = useZeroGcHooks;
  }

  public getMaxSnapshotByteLength(): number {
    return this.maxBytes;
  }

  public serialize(): Uint8Array {
    this.serializeCalls += 1;
    const out = new Uint8Array(this.maxBytes);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    dv.setInt32(0, this.value, true);
    return out;
  }

  public serializeInto(dest: Uint8Array): number {
    this.serializeIntoCalls += 1;
    const dv = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
    dv.setInt32(0, this.value, true);
    return 4;
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeCalls += 1;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.value = dv.getInt32(0, true);
  }

  public deserializeInPlace(src: Uint8Array): void {
    this.deserializeInPlaceCalls += 1;
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    this.value = dv.getInt32(0, true);
  }
}

function makeFallbackSim(size = 8): {
  state: { value: number; serializeCalls: number; deserializeCalls: number };
  sim: RollbackSnapshotSim;
} {
  const state = { value: 0, serializeCalls: 0, deserializeCalls: 0 };
  const sim: RollbackSnapshotSim = {
    serialize(): Uint8Array {
      state.serializeCalls += 1;
      const buf = new Uint8Array(size);
      new DataView(buf.buffer).setInt32(0, state.value, true);
      return buf;
    },
    deserialize(bytes: Uint8Array): void {
      state.deserializeCalls += 1;
      state.value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true);
    },
  };
  return { state, sim };
}

function makeDigest(seed: number): StateDigest {
  return createStateDigest(
    (seed + 1) >>> 0,
    (seed + 2) >>> 0,
    (seed + 3) >>> 0,
    (seed + 4) >>> 0,
    (seed + 5) >>> 0,
  );
}

describe('RollbackSnapshotRing', () => {
  it('validates constructor options and defaults', () => {
    const ring = new RollbackSnapshotRing();
    expect(ring.getCapacity()).toBe(DEFAULT_ROLLBACK_RING_CAPACITY);
    expect(ring.getSlotByteCapacity()).toBe(DEFAULT_ROLLBACK_INITIAL_SLOT_BYTES);
    expect(ring.getCount()).toBe(0);
    expect(ring.getOldestTick()).toBe(-1);
    expect(ring.getNewestTick()).toBe(-1);

    expect(() => new RollbackSnapshotRing({ capacity: 1 })).toThrow(RangeError);
    expect(() => new RollbackSnapshotRing({ capacity: 0 })).toThrow(RangeError);
    expect(() => new RollbackSnapshotRing({ capacity: 3.5 })).toThrow(RangeError);
    expect(() => new RollbackSnapshotRing({ slotByteCapacity: 0 })).toThrow(RangeError);
    expect(() => new RollbackSnapshotRing({ slotByteCapacity: -8 })).toThrow(RangeError);
  });

  it('uses zero-GC serializeInto and deserializeInPlace hooks without calling serialize/deserialize', () => {
    const ring = new RollbackSnapshotRing({ capacity: 8, slotByteCapacity: 32 });
    const sim = new FakeInPlaceSim(16, true);

    sim.value = 101;
    const written0 = ring.saveFromSim(0, sim, makeDigest(10));
    expect(written0).toBe(4);

    sim.value = 202;
    ring.saveFromSim(1, sim, makeDigest(20));
    sim.value = 303;
    ring.saveFromSim(2, sim, makeDigest(30));

    expect(sim.serializeIntoCalls).toBe(3);
    expect(sim.serializeCalls).toBe(0);

    sim.value = 999;
    expect(ring.restoreIntoSim(1, sim)).toBe(true);
    expect(sim.value).toBe(202);
    expect(sim.deserializeInPlaceCalls).toBe(1);
    expect(sim.deserializeCalls).toBe(0);

    const view = ring.getView(1);
    expect(view).not.toBeNull();
    expect(view?.tick).toBe(1);
    expect(view?.byteLength).toBe(4);
    expect(digestsEqual(view!.hashes, makeDigest(20))).toBe(true);
    expect(ring.restoreIntoSim(99, sim)).toBe(false);
  });

  it('falls back cleanly to serialize() and deserialize() for legacy sims and grows slot capacity without losing older ticks', () => {
    const ring = new RollbackSnapshotRing({ capacity: 4, slotByteCapacity: 4 });
    const { state, sim } = makeFallbackSim(32);

    state.value = 42;
    ring.saveFromSim(10, sim, makeDigest(10));
    expect(ring.getSlotByteCapacity()).toBeGreaterThanOrEqual(32);

    state.value = 84;
    ring.saveFromSim(11, sim, makeDigest(11));

    // Grow even further while tick 10 and 11 are already stored
    const bigBytes = new Uint8Array(128);
    bigBytes[0] = 0xab;
    bigBytes[127] = 0xcd;
    ring.saveBytes(12, bigBytes, makeDigest(12));
    expect(ring.getSlotByteCapacity()).toBeGreaterThanOrEqual(128);

    // Older ticks 10 and 11 must remain intact after buffer growth
    state.value = 0;
    expect(ring.restoreIntoSim(10, sim)).toBe(true);
    expect(state.value).toBe(42);
    expect(ring.restoreIntoSim(11, sim)).toBe(true);
    expect(state.value).toBe(84);

    const view12 = ring.getView(12);
    expect(view12?.byteLength).toBe(128);
    expect(view12?.bytes[0]).toBe(0xab);
    expect(view12?.bytes[127]).toBe(0xcd);
  });

  it('overwrites oldest wrapped slots in O(1) and returns owned slice copies via copyBytes', () => {
    const ring = new RollbackSnapshotRing({ capacity: 4, slotByteCapacity: 16 });
    const sim = new FakeInPlaceSim(16, true);

    for (let t = 0; t < 7; t += 1) {
      sim.value = t * 100;
      ring.saveFromSim(t, sim, makeDigest(t));
    }

    // Capacity 4 -> ticks 3, 4, 5, 6 remain; 0, 1, 2 overwritten
    expect(ring.getCount()).toBe(4);
    expect(ring.getOldestTick()).toBe(3);
    expect(ring.getNewestTick()).toBe(6);
    expect(ring.has(2)).toBe(false);
    expect(ring.has(3)).toBe(true);
    expect(ring.has(6)).toBe(true);

    // Owned copy must not alias the ring slot when that slot is later overwritten
    const ownedCopy = ring.copyBytes(3);
    expect(ownedCopy).not.toBeNull();
    const before = new DataView(ownedCopy!.buffer).getInt32(0, true);
    expect(before).toBe(300);

    sim.value = 700;
    ring.saveFromSim(7, sim, makeDigest(7)); // Overwrites slot 3 (7 % 4 === 3)
    expect(ring.has(3)).toBe(false);
    expect(new DataView(ownedCopy!.buffer).getInt32(0, true)).toBe(300);
  });

  it('invalidates future ticks and clears cleanly without throwing on tick bounds', () => {
    const ring = new RollbackSnapshotRing({ capacity: 8, slotByteCapacity: 16 });
    const sim = new FakeInPlaceSim(16, true);

    for (let t = 5; t <= 10; t += 1) {
      sim.value = t;
      ring.saveFromSim(t, sim, makeDigest(t));
    }

    const removed = ring.invalidateAfter(7);
    expect(removed).toBe(3);
    expect(ring.getCount()).toBe(3);
    expect(ring.getOldestTick()).toBe(5);
    expect(ring.getNewestTick()).toBe(7);
    expect(ring.has(8)).toBe(false);
    expect(ring.has(7)).toBe(true);

    ring.clear();
    expect(ring.getCount()).toBe(0);
    expect(ring.getOldestTick()).toBe(-1);
    expect(ring.getNewestTick()).toBe(-1);
    expect(ring.has(5)).toBe(false);

    expect(() => ring.saveBytes(-1, new Uint8Array(4), makeDigest(0))).toThrow(RangeError);
    expect(() => ring.saveBytes(1.5, new Uint8Array(4), makeDigest(0))).toThrow(RangeError);
  });

  it('rejects out-of-range byte counts returned by serializeInto', () => {
    const ring = new RollbackSnapshotRing({ capacity: 4, slotByteCapacity: 16 });
    const badSim: RollbackSnapshotSim = {
      getMaxSnapshotByteLength: () => 8,
      serialize: () => new Uint8Array(8),
      serializeInto: () => 999,
      deserialize: () => undefined,
    };
    expect(() => ring.saveFromSim(0, badSim, makeDigest(0))).toThrow(RangeError);
  });
});
