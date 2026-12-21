import type { StateDigest, StateDigestSlotIndex } from './types.ts';

export const FNV1A_OFFSET_BASIS: number = 0x811c9dc5;
export const FNV1A_PRIME: number = 0x01000193;

/** Mix one unsigned byte into a 32-bit FNV-1a accumulator. */
export function fnv1aU8(hash: number, byte: number): number {
  return Math.imul((hash ^ (byte & 0xff)) >>> 0, FNV1A_PRIME) >>> 0;
}

/** Mix an unsigned 16-bit integer in canonical little-endian byte order. */
export function fnv1aU16(hash: number, value: number): number {
  const v = value & 0xffff;
  let h = fnv1aU8(hash, v & 0xff);
  h = fnv1aU8(h, (v >>> 8) & 0xff);
  return h;
}

/** Mix an unsigned 32-bit integer in canonical little-endian byte order. */
export function fnv1aU32(hash: number, value: number): number {
  const v = value >>> 0;
  let h = fnv1aU8(hash, v & 0xff);
  h = fnv1aU8(h, (v >>> 8) & 0xff);
  h = fnv1aU8(h, (v >>> 16) & 0xff);
  h = fnv1aU8(h, (v >>> 24) & 0xff);
  return h;
}

/** Mix a signed 32-bit integer in canonical little-endian byte order. */
export function fnv1aI32(hash: number, value: number): number {
  return fnv1aU32(hash, value >>> 0);
}

/** Hash a slice of a Uint8Array with 32-bit FNV-1a. */
export function fnv1aBytes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
  seed: number = FNV1A_OFFSET_BASIS,
): number {
  let h = seed >>> 0;
  const clampedEnd = end < bytes.length ? end : bytes.length;
  for (let i = start; i < clampedEnd; i++) {
    h = Math.imul((h ^ (bytes[i] ?? 0)) >>> 0, FNV1A_PRIME) >>> 0;
  }
  return h;
}

/** Hash the first `count` elements of a Uint16Array in little-endian byte order. */
export function fnv1aU16Array(
  arr: Uint16Array,
  count = arr.length,
  seed: number = FNV1A_OFFSET_BASIS,
): number {
  let h = seed >>> 0;
  const limit = count < arr.length ? count : arr.length;
  for (let i = 0; i < limit; i++) {
    h = fnv1aU16(h, arr[i] ?? 0);
  }
  return h;
}

/** Hash the first `count` elements of a Uint32Array in little-endian byte order. */
export function fnv1aU32Array(
  arr: Uint32Array,
  count = arr.length,
  seed: number = FNV1A_OFFSET_BASIS,
): number {
  let h = seed >>> 0;
  const limit = count < arr.length ? count : arr.length;
  for (let i = 0; i < limit; i++) {
    h = fnv1aU32(h, arr[i] ?? 0);
  }
  return h;
}

/** Hash the first `count` elements of an Int32Array in little-endian byte order. */
export function fnv1aI32Array(
  arr: Int32Array,
  count = arr.length,
  seed: number = FNV1A_OFFSET_BASIS,
): number {
  let h = seed >>> 0;
  const limit = count < arr.length ? count : arr.length;
  for (let i = 0; i < limit; i++) {
    h = fnv1aI32(h, arr[i] ?? 0);
  }
  return h;
}

/**
 * Combine 5 game-defined unsigned 32-bit subsystem slot hashes in canonical order
 * into a fixed-width 24-byte `StateDigest`.
 */
export function createStateDigest(
  slot0: number,
  slot1 = 0,
  slot2 = 0,
  slot3 = 0,
  slot4 = 0,
): StateDigest {
  const s0 = slot0 >>> 0;
  const s1 = slot1 >>> 0;
  const s2 = slot2 >>> 0;
  const s3 = slot3 >>> 0;
  const s4 = slot4 >>> 0;

  let root: number = FNV1A_OFFSET_BASIS;
  root = fnv1aU32(root, s0);
  root = fnv1aU32(root, s1);
  root = fnv1aU32(root, s2);
  root = fnv1aU32(root, s3);
  root = fnv1aU32(root, s4);

  return { root, slots: [s0, s1, s2, s3, s4] };
}

/** Create a defensive copy of a `StateDigest` (including its 5-slot tuple). */
export function cloneStateDigest(digest: StateDigest): StateDigest {
  return {
    root: digest.root >>> 0,
    slots: [
      digest.slots[0] >>> 0,
      digest.slots[1] >>> 0,
      digest.slots[2] >>> 0,
      digest.slots[3] >>> 0,
      digest.slots[4] >>> 0,
    ],
  };
}

/** Check exact equality across root and all 5 digest slots. */
export function digestsEqual(a: StateDigest, b: StateDigest): boolean {
  return (
    (a.root >>> 0) === (b.root >>> 0) &&
    (a.slots[0] >>> 0) === (b.slots[0] >>> 0) &&
    (a.slots[1] >>> 0) === (b.slots[1] >>> 0) &&
    (a.slots[2] >>> 0) === (b.slots[2] >>> 0) &&
    (a.slots[3] >>> 0) === (b.slots[3] >>> 0) &&
    (a.slots[4] >>> 0) === (b.slots[4] >>> 0)
  );
}

/** Return the first slot index (`0..4`) or `'root'` that differs between two digests, or `null` if identical. */
export function firstDivergingDigestSlot(
  a: StateDigest,
  b: StateDigest,
): StateDigestSlotIndex | 'root' | null {
  if ((a.slots[0] >>> 0) !== (b.slots[0] >>> 0)) return 0;
  if ((a.slots[1] >>> 0) !== (b.slots[1] >>> 0)) return 1;
  if ((a.slots[2] >>> 0) !== (b.slots[2] >>> 0)) return 2;
  if ((a.slots[3] >>> 0) !== (b.slots[3] >>> 0)) return 3;
  if ((a.slots[4] >>> 0) !== (b.slots[4] >>> 0)) return 4;
  if ((a.root >>> 0) !== (b.root >>> 0)) return 'root';
  return null;
}
