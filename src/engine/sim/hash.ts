import type { SubsystemHashes } from './types.ts';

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

/** Combine the 5 subsystem hashes in canonical order into a complete SubsystemHashes record. */
export function combineSubsystemHashes(
  parts: Omit<SubsystemHashes, 'root'>,
): SubsystemHashes {
  const units = parts.units >>> 0;
  const buildings = parts.buildings >>> 0;
  const economy = parts.economy >>> 0;
  const rng = parts.rng >>> 0;
  const flow = parts.flow >>> 0;

  let root: number = FNV1A_OFFSET_BASIS;
  root = fnv1aU32(root, units);
  root = fnv1aU32(root, buildings);
  root = fnv1aU32(root, economy);
  root = fnv1aU32(root, rng);
  root = fnv1aU32(root, flow);

  return { units, buildings, economy, rng, flow, root };
}

/** Check exact equality across all subsystem hashes and root. */
export function hashesEqual(a: SubsystemHashes, b: SubsystemHashes): boolean {
  return (
    a.root === b.root &&
    a.units === b.units &&
    a.buildings === b.buildings &&
    a.economy === b.economy &&
    a.rng === b.rng &&
    a.flow === b.flow
  );
}

/** Return the first subsystem key that differs between two snapshots, or null if identical. */
export function firstDivergingSubsystem(
  a: SubsystemHashes,
  b: SubsystemHashes,
): keyof SubsystemHashes | null {
  if (a.units !== b.units) return 'units';
  if (a.buildings !== b.buildings) return 'buildings';
  if (a.economy !== b.economy) return 'economy';
  if (a.rng !== b.rng) return 'rng';
  if (a.flow !== b.flow) return 'flow';
  if (a.root !== b.root) return 'root';
  return null;
}
