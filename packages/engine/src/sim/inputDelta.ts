export const DEFAULT_INPUT_HELD_MASK = 0x0f as const;
export const DEFAULT_INPUT_EDGE_MASK = 0xf0 as const;

export interface InputDeltaTrackerOptions {
  /** Bitmask of persistent held bits within the `u8` command byte (default `0x0f`). */
  readonly heldMask?: number;
  /** Bitmask of one-shot latched edge bits disjoint from `heldMask` (default `~heldMask & 0xff`). */
  readonly edgeMask?: number;
  /** Initial emitted held state (default `0`). */
  readonly initialHeld?: number;
}

function assertU8Mask(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new RangeError(`InputDeltaTracker ${name} out of u8 range: ${value}`);
  }
  return value & 0xff;
}

/**
 * Deterministic zero-GC 1-byte (`u8`) input-delta tracker.
 *
 * Splits an 8-bit command byte into persistent held bits (e.g. 4-directional movement `0x0f`)
 * and one-shot latched edge bits / discrete fields (e.g. dash, draft pick, reboot `0xf0`).
 * Emits a `u8` command on `flush()` / `sample()` only when the held bitmask changes or
 * at least one edge bit is queued, cutting steady-state network & replay traffic.
 */
export class InputDeltaTracker {
  public readonly heldMask: number;
  public readonly edgeMask: number;

  private lastEmittedHeld: number;
  private currentHeld: number;
  private queuedEdges = 0;

  public constructor(options: InputDeltaTrackerOptions = {}) {
    const heldMask = assertU8Mask(
      'heldMask',
      options.heldMask ?? DEFAULT_INPUT_HELD_MASK,
    );
    const edgeMask = assertU8Mask(
      'edgeMask',
      options.edgeMask ?? (~heldMask & 0xff),
    );
    if ((heldMask & edgeMask) !== 0) {
      throw new RangeError(
        `InputDeltaTracker heldMask (0x${heldMask.toString(16)}) and edgeMask (0x${edgeMask.toString(16)}) must be disjoint`,
      );
    }

    this.heldMask = heldMask;
    this.edgeMask = edgeMask;
    const initial = (options.initialHeld ?? 0) & heldMask;
    this.lastEmittedHeld = initial;
    this.currentHeld = initial;
  }

  /** Replace the current held bitmask (masked to `heldMask`). */
  public setHeld(mask: number): void {
    this.currentHeld = mask & this.heldMask;
  }

  /** Set or clear specific bit(s) within `heldMask`. */
  public setHeldBit(bitMask: number, pressed: boolean): void {
    const masked = bitMask & this.heldMask;
    if (pressed) {
      this.currentHeld |= masked;
    } else {
      this.currentHeld &= ~masked;
    }
  }

  /** Latch one-shot edge bit(s) (masked to `edgeMask`) until the next `flush()`. */
  public triggerEdge(edgeBits: number): void {
    this.queuedEdges |= edgeBits & this.edgeMask;
  }

  /**
   * Atomically overwrite a multi-bit edge sub-field (e.g. 2-bit draft pick `0x60`)
   * without disturbing sibling edge bits.
   */
  public setEdgeField(fieldMask: number, fieldValue: number): void {
    const maskedField = fieldMask & this.edgeMask;
    this.queuedEdges =
      (this.queuedEdges & ~maskedField) | (fieldValue & maskedField);
  }

  /**
   * Sample live held bits (and optional one-shot edges) at a tick boundary and emit
   * the packed `u8` command byte if anything changed, or `null` when silent.
   */
  public sample(heldMask: number, edgeBits = 0): number | null {
    this.currentHeld = heldMask & this.heldMask;
    if (edgeBits !== 0) {
      this.queuedEdges |= edgeBits & this.edgeMask;
    }
    return this.flush();
  }

  /** Emit the pending `u8` delta byte and clear latched edges, or return `null` when unchanged. */
  public flush(): number | null {
    const held = this.currentHeld;
    const edges = this.queuedEdges;
    if (held === this.lastEmittedHeld && edges === 0) {
      return null;
    }
    this.lastEmittedHeld = held;
    this.queuedEdges = 0;
    return (held | edges) & 0xff;
  }

  /** Inspect the byte that `flush()` would emit without mutating tracker state. */
  public peekPendingByte(): number | null {
    if (this.currentHeld === this.lastEmittedHeld && this.queuedEdges === 0) {
      return null;
    }
    return (this.currentHeld | this.queuedEdges) & 0xff;
  }

  public getLastEmittedHeld(): number {
    return this.lastEmittedHeld;
  }

  public getCurrentHeld(): number {
    return this.currentHeld;
  }

  public getQueuedEdges(): number {
    return this.queuedEdges;
  }

  /** Synchronize the last-emitted held mask after a rewind, reconnect, or branch resync. */
  public syncEmittedHeld(heldMask: number): void {
    this.lastEmittedHeld = heldMask & this.heldMask;
  }

  /** Reset current held state, last-emitted held state, and any queued edges. */
  public reset(initialHeld = 0): void {
    const masked = initialHeld & this.heldMask;
    this.currentHeld = masked;
    this.lastEmittedHeld = masked;
    this.queuedEdges = 0;
  }
}
