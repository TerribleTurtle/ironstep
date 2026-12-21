import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INPUT_EDGE_MASK,
  DEFAULT_INPUT_HELD_MASK,
  InputDeltaTracker,
} from './inputDelta.ts';

describe('inputDelta.ts 1-byte u8 InputDeltaTracker', () => {
  it('emits only on held-mask transitions and returns null on steady ticks', () => {
    const tracker = new InputDeltaTracker();
    expect(DEFAULT_INPUT_HELD_MASK).toBe(0x0f);
    expect(DEFAULT_INPUT_EDGE_MASK).toBe(0xf0);

    // Initial idle tick emits nothing
    expect(tracker.flush()).toBeNull();
    expect(tracker.getLastEmittedHeld()).toBe(0);

    // Move UP (bit 0) -> emits 0x01
    tracker.setHeldBit(0x01, true);
    expect(tracker.peekPendingByte()).toBe(0x01);
    expect(tracker.flush()).toBe(0x01);

    // Holding UP across subsequent ticks emits null (0-byte bandwidth)
    expect(tracker.flush()).toBeNull();
    expect(tracker.flush()).toBeNull();

    // Add RIGHT (bit 3) -> emits 0x09 (UP | RIGHT)
    tracker.setHeldBit(0x08, true);
    expect(tracker.flush()).toBe(0x09);
    expect(tracker.flush()).toBeNull();

    // Release all movement -> emits 0x00
    tracker.setHeld(0);
    expect(tracker.flush()).toBe(0x00);
    expect(tracker.flush()).toBeNull();
  });

  it('latches one-shot edge bits and multi-bit edge fields cleanly until flush', () => {
    const tracker = new InputDeltaTracker();
    tracker.setHeld(0x05); // UP | LEFT
    expect(tracker.flush()).toBe(0x05);

    // Dash (bit 4) + Reboot (bit 7) latched between ticks while held stays 0x05
    tracker.triggerEdge(0x10);
    tracker.triggerEdge(0x80);
    // Draft pick field (bits 5..6 = 0x60): pick 1 then change mind to pick 2 before tick
    tracker.setEdgeField(0x60, 1 << 5);
    tracker.setEdgeField(0x60, 2 << 5);

    const emitted = tracker.flush();
    expect(emitted).toBe(0x05 | 0x10 | (2 << 5) | 0x80);
    // Edges clear after flush; held stays 0x05 so next tick emits null
    expect(tracker.getQueuedEdges()).toBe(0);
    expect(tracker.flush()).toBeNull();

    // Even if a tap toggles a held bit on+off within one tick, an edge still emits
    tracker.setHeldBit(0x02, true);
    tracker.setHeldBit(0x02, false);
    tracker.triggerEdge(0x10);
    expect(tracker.flush()).toBe(0x05 | 0x10);
    expect(tracker.flush()).toBeNull();
  });

  it('supports sample(held, edge), custom masks, reset, and syncEmittedHeld', () => {
    const tracker = new InputDeltaTracker({
      heldMask: 0x3f,
      edgeMask: 0xc0,
      initialHeld: 0x03,
    });
    expect(tracker.getLastEmittedHeld()).toBe(0x03);
    expect(tracker.sample(0x03)).toBeNull();
    expect(tracker.sample(0x03, 0x40)).toBe(0x43);
    expect(tracker.sample(0x03)).toBeNull();

    // Masks out bits outside heldMask / edgeMask
    expect(tracker.sample(0xff, 0x0f)).toBe(0x3f);

    // After rewind/reconnect, remote sim has held=0x00 while live keys still hold 0x3f
    tracker.syncEmittedHeld(0x00);
    expect(tracker.flush()).toBe(0x3f);
    expect(tracker.flush()).toBeNull();

    tracker.reset(0x00);
    expect(tracker.getCurrentHeld()).toBe(0x00);
    expect(tracker.getLastEmittedHeld()).toBe(0x00);
    expect(tracker.getQueuedEdges()).toBe(0x00);
    expect(tracker.flush()).toBeNull();
  });

  it('rejects invalid or overlapping masks', () => {
    expect(() => new InputDeltaTracker({ heldMask: -1 })).toThrow(RangeError);
    expect(() => new InputDeltaTracker({ heldMask: 0x100 })).toThrow(RangeError);
    expect(() => new InputDeltaTracker({ edgeMask: 0x1ff })).toThrow(RangeError);
    expect(
      () => new InputDeltaTracker({ heldMask: 0x0f, edgeMask: 0x08 }),
    ).toThrow(RangeError);
  });
});
