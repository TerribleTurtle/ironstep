import { describe, expect, it } from 'vitest';
import { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import {
  ACTION_DASH,
  ACTION_SYSTEM_REBOOT,
  INPUT_EDGE_MASK,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
} from '../game/sim/config.ts';
import {
  classifyNullSwarmHotkey,
  flushNullSwarmInputDelta,
} from './hudHelpers.ts';

describe('Null Swarm input delta flush & pause hotkey gating', () => {
  it('does not drain InputDeltaTracker while in co-op lobby or disconnected co-op', () => {
    const tracker = new InputDeltaTracker({
      heldMask: INPUT_MOVE_MASK,
      edgeMask: INPUT_EDGE_MASK,
    });
    tracker.setHeld(INPUT_RIGHT);
    tracker.triggerEdge(ACTION_DASH);

    const sentCoop: number[] = [];
    const sentSolo: number[] = [];

    // In co-op lobby: must NOT flush tracker (pending byte preserved!)
    expect(
      flushNullSwarmInputDelta(tracker, {
        isCoopActive: true,
        isInCoopLobby: true,
        isCoopConnected: true,
        sendCoopInputByte: (b) => {
          sentCoop.push(b);
        },
        enqueueSoloInputByte: (b) => {
          sentSolo.push(b);
        },
      }),
    ).toBe(false);
    expect(sentCoop).toEqual([]);
    expect(tracker.peekPendingByte()).toBe(INPUT_RIGHT | ACTION_DASH);

    // Co-op active but disconnected/reconnecting: must NOT flush tracker
    expect(
      flushNullSwarmInputDelta(tracker, {
        isCoopActive: true,
        isInCoopLobby: false,
        isCoopConnected: false,
        sendCoopInputByte: (b) => {
          sentCoop.push(b);
        },
        enqueueSoloInputByte: (b) => {
          sentSolo.push(b);
        },
      }),
    ).toBe(false);
    expect(sentCoop).toEqual([]);
    expect(tracker.peekPendingByte()).toBe(INPUT_RIGHT | ACTION_DASH);

    // Once live and connected: flushes the preserved delta cleanly
    expect(
      flushNullSwarmInputDelta(tracker, {
        isCoopActive: true,
        isInCoopLobby: false,
        isCoopConnected: true,
        sendCoopInputByte: (b) => {
          sentCoop.push(b);
        },
        enqueueSoloInputByte: (b) => {
          sentSolo.push(b);
        },
      }),
    ).toBe(true);
    expect(sentCoop).toEqual([INPUT_RIGHT | ACTION_DASH]);
    expect(tracker.peekPendingByte()).toBeNull();
    expect(sentSolo).toEqual([]);
  });

  it('enqueues solo input deltas directly when co-op is inactive', () => {
    const tracker = new InputDeltaTracker({
      heldMask: INPUT_MOVE_MASK,
      edgeMask: INPUT_EDGE_MASK,
    });
    tracker.triggerEdge(ACTION_SYSTEM_REBOOT);

    const sentSolo: number[] = [];
    expect(
      flushNullSwarmInputDelta(tracker, {
        isCoopActive: false,
        isInCoopLobby: false,
        isCoopConnected: false,
        sendCoopInputByte: () => {},
        enqueueSoloInputByte: (b) => {
          sentSolo.push(b);
        },
      }),
    ).toBe(true);
    expect(sentSolo).toEqual([ACTION_SYSTEM_REBOOT]);
  });

  it('gates movement, dash, reboot, and non-solo-draft hotkeys while paused while keeping Escape, Mute, Space, and solo draft picks working', () => {
    const basePausedCoop = {
      repeat: false,
      isEditableTarget: false,
      isAnyModalOpen: false,
      isBlockingModalOpen: false,
      isSoloDraftOpen: false,
      paused: true,
    } as const;

    // Co-op paused (no modal): gameplay inputs must be blocked!
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'KeyW' })).toEqual({
      kind: 'none',
    });
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'ArrowRight' })).toEqual({
      kind: 'none',
    });
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'ShiftLeft' })).toEqual({
      kind: 'none',
    });
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'KeyR' })).toEqual({
      kind: 'none',
    });
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'Digit1' })).toEqual({
      kind: 'none',
    });

    // Co-op paused: Space (unpause), KeyM (mute), Escape (pause menu) still work
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'Space' })).toEqual({
      kind: 'toggle_pause',
    });
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'KeyM' })).toEqual({
      kind: 'toggle_mute',
    });
    expect(classifyNullSwarmHotkey({ ...basePausedCoop, code: 'Escape' })).toEqual({
      kind: 'open_pause_menu',
    });

    // Solo level-up draft (paused + solo draft open): Digit1..3 still pick cards, Space/WASD blocked
    const soloDraft = {
      ...basePausedCoop,
      isAnyModalOpen: true,
      isSoloDraftOpen: true,
    };
    expect(classifyNullSwarmHotkey({ ...soloDraft, code: 'Digit2' })).toEqual({
      kind: 'draft_pick',
      choice: 2,
    });
    expect(classifyNullSwarmHotkey({ ...soloDraft, code: 'KeyW' })).toEqual({
      kind: 'none',
    });
    expect(classifyNullSwarmHotkey({ ...soloDraft, code: 'Space' })).toEqual({
      kind: 'none',
    });

    // Live unpaused play: all gameplay hotkeys active
    const live = { ...basePausedCoop, paused: false };
    expect(classifyNullSwarmHotkey({ ...live, code: 'KeyD' })).toEqual({
      kind: 'move',
      moveBit: INPUT_RIGHT,
    });
    expect(classifyNullSwarmHotkey({ ...live, code: 'ShiftRight' })).toEqual({
      kind: 'dash',
    });
    expect(classifyNullSwarmHotkey({ ...live, code: 'KeyR' })).toEqual({
      kind: 'reboot',
    });
    expect(classifyNullSwarmHotkey({ ...live, code: 'Digit3' })).toEqual({
      kind: 'draft_pick',
      choice: 3,
    });
  });
});
