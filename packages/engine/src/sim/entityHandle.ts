/**
 * Generational unsigned 32-bit entity handle packing (`(gen << 16) | slot`).
 *
 * - `slot`: 16-bit pool index in `[0, 0xffff]`
 * - `gen`: 16-bit live generation in `[1, 0xffff]` (`0` is reserved for `NULL_ENTITY_HANDLE`)
 *
 * Every valid packed handle is strictly non-zero and stores cleanly inside a `Uint32Array`.
 */
export const NULL_ENTITY_HANDLE = 0 as const;
export const ENTITY_HANDLE_SLOT_MASK = 0xffff as const;
export const ENTITY_HANDLE_GEN_MASK = 0xffff as const;
export const MAX_ENTITY_HANDLE_SLOT = ENTITY_HANDLE_SLOT_MASK;
export const MAX_ENTITY_HANDLE_GEN = ENTITY_HANDLE_GEN_MASK;

/** Pack a pool `slot` (`0..65535`) and live `gen` (`1..65535`) into a non-zero `u32` handle. */
export function packEntityHandle(slot: number, gen: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot > MAX_ENTITY_HANDLE_SLOT) {
    throw new RangeError(`packEntityHandle slot out of range: ${slot}`);
  }
  if (!Number.isInteger(gen) || gen < 1 || gen > MAX_ENTITY_HANDLE_GEN) {
    throw new RangeError(`packEntityHandle gen out of range: ${gen}`);
  }
  return (((gen & ENTITY_HANDLE_GEN_MASK) << 16) | (slot & ENTITY_HANDLE_SLOT_MASK)) >>> 0;
}

/** Extract the 16-bit pool slot index (`0..65535`) from a packed `u32` handle. */
export function unpackHandleSlot(handle: number): number {
  return (handle >>> 0) & ENTITY_HANDLE_SLOT_MASK;
}

/** Extract the 16-bit generation (`0..65535`, `0` for null) from a packed `u32` handle. */
export function unpackHandleGen(handle: number): number {
  return (handle >>> 16) & ENTITY_HANDLE_GEN_MASK;
}

/** Return true when `handle` is `NULL_ENTITY_HANDLE` (`0`). */
export function isNullEntityHandle(handle: number): boolean {
  return (handle >>> 0) === NULL_ENTITY_HANDLE;
}

/** Advance a 16-bit entity generation across `1..65535`, skipping `0` on wrap-around. */
export function nextHandleGen(gen: number): number {
  if (!Number.isInteger(gen) || gen < 0 || gen > MAX_ENTITY_HANDLE_GEN) {
    throw new RangeError(`nextHandleGen gen out of range: ${gen}`);
  }
  return gen >= MAX_ENTITY_HANDLE_GEN ? 1 : gen + 1;
}

/**
 * Zero-allocation liveness check against a SoA generation array.
 * Returns true iff `handle` is non-null, its slot is in bounds, and its generation matches.
 */
export function isHandleAlive(
  handle: number,
  generations: Uint16Array | Uint32Array | Int32Array,
): boolean {
  const normalized = handle >>> 0;
  if (normalized === NULL_ENTITY_HANDLE) {
    return false;
  }
  const slot = normalized & ENTITY_HANDLE_SLOT_MASK;
  if (slot >= generations.length) {
    return false;
  }
  const gen = (normalized >>> 16) & ENTITY_HANDLE_GEN_MASK;
  return gen !== 0 && generations[slot] === gen;
}
