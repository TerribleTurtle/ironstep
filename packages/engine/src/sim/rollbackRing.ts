import { createStateDigest } from './hash.ts';
import { STATE_DIGEST_SLOT_COUNT } from './types.ts';
import type { StateDigest } from './types.ts';

export const DEFAULT_ROLLBACK_RING_CAPACITY = 32 as const;
export const DEFAULT_ROLLBACK_INITIAL_SLOT_BYTES = 4096 as const;

export interface RollbackSnapshotRingOptions {
  /** Number of pre-allocated snapshot slots (`>= 2`, defaults to `32`). */
  readonly capacity?: number;
  /** Initial per-slot byte capacity (`>= 1`, defaults to `4096`). */
  readonly slotByteCapacity?: number;
}

export interface RollbackSnapshotSim {
  serialize(): Uint8Array;
  deserialize(bytes: Uint8Array): void;
  getMaxSnapshotByteLength?(): number;
  serializeInto?(dest: Uint8Array): number;
  deserializeInPlace?(src: Uint8Array): void;
}

export interface RollbackSnapshotSlotView {
  readonly tick: number;
  readonly byteLength: number;
  /**
   * Live subarray view into the pre-allocated ring slot (`0..byteLength`).
   * Call `copyBytes(tick)` if the caller needs an owned buffer across future writes.
   */
  readonly bytes: Uint8Array;
  readonly hashes: StateDigest;
}

function assertValidTick(tick: number, label: string): number {
  if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
    throw new RangeError(`${label}: invalid tick ${tick}`);
  }
  return tick >>> 0;
}

/**
 * Pre-allocated O(1) circular buffer for rollback snapshots.
 * Supports zero-GC `serializeInto` / `deserializeInPlace` hooks while falling back
 * seamlessly to `serialize()` / `deserialize()` for standard `SimModule` implementations.
 */
export class RollbackSnapshotRing {
  private readonly capacity: number;
  private slotByteCapacity: number;
  private slotBuffers: Uint8Array[];
  private readonly ticks: Uint32Array;
  private readonly byteLengths: Uint32Array;
  private readonly occupied: Uint8Array;
  private readonly hashRoots: Uint32Array;
  private readonly hashSlots: Uint32Array;
  private count = 0;

  public constructor(options: RollbackSnapshotRingOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_ROLLBACK_RING_CAPACITY;
    if (!Number.isInteger(capacity) || capacity < 2) {
      throw new RangeError(
        `RollbackSnapshotRing capacity must be an integer >= 2, got ${capacity}`,
      );
    }
    const slotByteCapacity =
      options.slotByteCapacity ?? DEFAULT_ROLLBACK_INITIAL_SLOT_BYTES;
    if (!Number.isInteger(slotByteCapacity) || slotByteCapacity < 1) {
      throw new RangeError(
        `RollbackSnapshotRing slotByteCapacity must be an integer >= 1, got ${slotByteCapacity}`,
      );
    }

    this.capacity = capacity;
    this.slotByteCapacity = slotByteCapacity;
    this.slotBuffers = new Array<Uint8Array>(capacity);
    for (let i = 0; i < capacity; i += 1) {
      this.slotBuffers[i] = new Uint8Array(slotByteCapacity);
    }
    this.ticks = new Uint32Array(capacity);
    this.byteLengths = new Uint32Array(capacity);
    this.occupied = new Uint8Array(capacity);
    this.hashRoots = new Uint32Array(capacity);
    this.hashSlots = new Uint32Array(capacity * STATE_DIGEST_SLOT_COUNT);
  }

  public getCapacity(): number {
    return this.capacity;
  }

  public getSlotByteCapacity(): number {
    return this.slotByteCapacity;
  }

  public getCount(): number {
    return this.count;
  }

  public getOldestTick(): number {
    if (this.count === 0) return -1;
    let oldest = 0xffffffff;
    for (let i = 0; i < this.capacity; i += 1) {
      if (this.occupied[i] === 1) {
        const t = this.ticks[i] ?? 0;
        if (t < oldest) {
          oldest = t;
        }
      }
    }
    return oldest;
  }

  public getNewestTick(): number {
    if (this.count === 0) return -1;
    let newest = 0;
    for (let i = 0; i < this.capacity; i += 1) {
      if (this.occupied[i] === 1) {
        const t = this.ticks[i] ?? 0;
        if (t > newest) {
          newest = t;
        }
      }
    }
    return newest;
  }

  public has(tick: number): boolean {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      return false;
    }
    const uTick = tick >>> 0;
    const idx = uTick % this.capacity;
    return this.occupied[idx] === 1 && this.ticks[idx] === uTick;
  }

  /** Capture a simulation snapshot directly into the ring slot for `tick`. */
  public saveFromSim(
    tick: number,
    sim: RollbackSnapshotSim,
    hashes: StateDigest,
  ): number {
    const uTick = assertValidTick(tick, 'RollbackSnapshotRing.saveFromSim');
    if (sim.getMaxSnapshotByteLength !== undefined) {
      const requiredBytes = sim.getMaxSnapshotByteLength();
      if (!Number.isInteger(requiredBytes) || requiredBytes < 0) {
        throw new RangeError(
          `SimModule.getMaxSnapshotByteLength() returned invalid size: ${requiredBytes}`,
        );
      }
      if (requiredBytes > this.slotByteCapacity) {
        this.growSlotCapacity(requiredBytes);
      }
    }

    if (sim.serializeInto !== undefined) {
      const idx = uTick % this.capacity;
      const dest = this.slotBuffers[idx];
      if (dest === undefined) {
        throw new Error(`RollbackSnapshotRing missing slot buffer at index ${idx}`);
      }
      const written = sim.serializeInto(dest);
      if (!Number.isInteger(written) || written < 0 || written > dest.byteLength) {
        throw new RangeError(
          `SimModule.serializeInto() returned out-of-range byte length ${written} (capacity ${dest.byteLength})`,
        );
      }
      this.commitSlotMetadata(idx, uTick, written, hashes);
      return written;
    }

    const bytes = sim.serialize();
    this.saveBytes(uTick, bytes, hashes);
    return bytes.byteLength;
  }

  /** Copy `bytes` into the pre-allocated ring slot for `tick`. */
  public saveBytes(
    tick: number,
    bytes: Uint8Array,
    hashes: StateDigest,
  ): void {
    const uTick = assertValidTick(tick, 'RollbackSnapshotRing.saveBytes');
    if (bytes.byteLength > this.slotByteCapacity) {
      this.growSlotCapacity(bytes.byteLength);
    }
    const idx = uTick % this.capacity;
    const dest = this.slotBuffers[idx];
    if (dest === undefined) {
      throw new Error(`RollbackSnapshotRing missing slot buffer at index ${idx}`);
    }
    dest.set(bytes, 0);
    this.commitSlotMetadata(idx, uTick, bytes.byteLength, hashes);
  }

  /** Restore `sim` from the stored snapshot at `tick`, preferring `deserializeInPlace`. */
  public restoreIntoSim(tick: number, sim: RollbackSnapshotSim): boolean {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      return false;
    }
    const uTick = tick >>> 0;
    const idx = uTick % this.capacity;
    if (this.occupied[idx] !== 1 || this.ticks[idx] !== uTick) {
      return false;
    }
    const buf = this.slotBuffers[idx];
    if (buf === undefined) {
      return false;
    }
    const byteLength = this.byteLengths[idx] ?? 0;
    const view = buf.subarray(0, byteLength);
    if (sim.deserializeInPlace !== undefined) {
      sim.deserializeInPlace(view);
    } else {
      sim.deserialize(view);
    }
    return true;
  }

  /** Return a live subarray view and cloned digest for `tick`, or `null` if absent. */
  public getView(tick: number): RollbackSnapshotSlotView | null {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      return null;
    }
    const uTick = tick >>> 0;
    const idx = uTick % this.capacity;
    if (this.occupied[idx] !== 1 || this.ticks[idx] !== uTick) {
      return null;
    }
    const buf = this.slotBuffers[idx];
    if (buf === undefined) {
      return null;
    }
    const byteLength = this.byteLengths[idx] ?? 0;
    return {
      tick: uTick,
      byteLength,
      bytes: buf.subarray(0, byteLength),
      hashes: this.readDigestAt(idx),
    };
  }

  /** Return a cloned `StateDigest` for `tick`, or `null` if absent. */
  public getHashes(tick: number): StateDigest | null {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      return null;
    }
    const uTick = tick >>> 0;
    const idx = uTick % this.capacity;
    if (this.occupied[idx] !== 1 || this.ticks[idx] !== uTick) {
      return null;
    }
    return this.readDigestAt(idx);
  }

  /** Return an owned `.slice()` copy of the snapshot bytes at `tick`, or `null` if absent. */
  public copyBytes(tick: number): Uint8Array | null {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      return null;
    }
    const uTick = tick >>> 0;
    const idx = uTick % this.capacity;
    if (this.occupied[idx] !== 1 || this.ticks[idx] !== uTick) {
      return null;
    }
    const buf = this.slotBuffers[idx];
    if (buf === undefined) {
      return null;
    }
    const byteLength = this.byteLengths[idx] ?? 0;
    return buf.slice(0, byteLength);
  }

  /** Invalidate all stored snapshots strictly newer than `tickInclusive`. Returns removed count. */
  public invalidateAfter(tickInclusive: number): number {
    const cutoff = assertValidTick(
      tickInclusive,
      'RollbackSnapshotRing.invalidateAfter',
    );
    let removed = 0;
    for (let i = 0; i < this.capacity; i += 1) {
      if (this.occupied[i] === 1 && (this.ticks[i] ?? 0) > cutoff) {
        this.occupied[i] = 0;
        this.byteLengths[i] = 0;
        this.count -= 1;
        removed += 1;
      }
    }
    return removed;
  }

  /** Clear all slot occupancy markers while preserving pre-allocated buffers. */
  public clear(): void {
    this.occupied.fill(0);
    this.byteLengths.fill(0);
    this.count = 0;
  }

  private commitSlotMetadata(
    idx: number,
    uTick: number,
    byteLength: number,
    hashes: StateDigest,
  ): void {
    if (this.occupied[idx] === 0) {
      this.occupied[idx] = 1;
      this.count += 1;
    }
    this.ticks[idx] = uTick;
    this.byteLengths[idx] = byteLength >>> 0;
    this.hashRoots[idx] = hashes.root >>> 0;
    const base = idx * STATE_DIGEST_SLOT_COUNT;
    this.hashSlots[base] = hashes.slots[0] >>> 0;
    this.hashSlots[base + 1] = hashes.slots[1] >>> 0;
    this.hashSlots[base + 2] = hashes.slots[2] >>> 0;
    this.hashSlots[base + 3] = hashes.slots[3] >>> 0;
    this.hashSlots[base + 4] = hashes.slots[4] >>> 0;
  }

  private readDigestAt(idx: number): StateDigest {
    const base = idx * STATE_DIGEST_SLOT_COUNT;
    const digest = createStateDigest(
      this.hashSlots[base] ?? 0,
      this.hashSlots[base + 1] ?? 0,
      this.hashSlots[base + 2] ?? 0,
      this.hashSlots[base + 3] ?? 0,
      this.hashSlots[base + 4] ?? 0,
    );
    const storedRoot = this.hashRoots[idx] ?? 0;
    if (digest.root === storedRoot) {
      return digest;
    }
    return {
      root: storedRoot,
      slots: digest.slots,
    };
  }

  private growSlotCapacity(minRequiredBytes: number): void {
    let nextCapacity = this.slotByteCapacity;
    while (nextCapacity < minRequiredBytes) {
      nextCapacity = Math.max(nextCapacity * 2, minRequiredBytes);
    }
    const nextBuffers = new Array<Uint8Array>(this.capacity);
    for (let i = 0; i < this.capacity; i += 1) {
      const nextBuf = new Uint8Array(nextCapacity);
      if (this.occupied[i] === 1) {
        const prevBuf = this.slotBuffers[i];
        const prevLen = this.byteLengths[i] ?? 0;
        if (prevBuf !== undefined && prevLen > 0) {
          nextBuf.set(prevBuf.subarray(0, prevLen), 0);
        }
      }
      nextBuffers[i] = nextBuf;
    }
    this.slotBuffers = nextBuffers;
    this.slotByteCapacity = nextCapacity;
  }
}
