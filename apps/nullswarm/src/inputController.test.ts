import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTION_DASH,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  INPUT_RIGHT,
  INPUT_UP,
} from './game/sim/config.ts';
import { NullSwarmInputController } from './inputController.ts';
import {
  generateSeed,
  parseQueryAutostart,
  parseQueryRoom,
  parseQuerySeed,
} from './sessionController.ts';

interface StubEventTarget {
  readonly listeners: Map<string, Set<(evt: unknown) => void>>;
  addEventListener: (type: string, fn: (evt: unknown) => void) => void;
  removeEventListener: (type: string, fn: (evt: unknown) => void) => void;
  dispatch: (type: string, evt: unknown) => void;
}

function makeStubTarget(): StubEventTarget {
  const listeners = new Map<string, Set<(evt: unknown) => void>>();
  return {
    listeners,
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, evt) {
      const set = listeners.get(type);
      if (set === undefined) return;
      for (const fn of set) {
        fn(evt);
      }
    },
  };
}

describe('NullSwarmInputController & session query helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('routes keyboard hotkeys, Escape stopImmediatePropagation, touch masks, and cleans up all listeners on dispose', () => {
    const winTarget = makeStubTarget();
    const docTarget = makeStubTarget();
    const stageTarget = makeStubTarget();
    const attrs = new Map<string, string>();
    const storage = new Map<string, string>();

    vi.stubGlobal('window', {
      addEventListener: winTarget.addEventListener,
      removeEventListener: winTarget.removeEventListener,
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: docTarget.addEventListener,
      removeEventListener: docTarget.removeEventListener,
    });

    const stageStub = {
      addEventListener: stageTarget.addEventListener,
      removeEventListener: stageTarget.removeEventListener,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      removeAttribute: (k: string) => {
        attrs.delete(k);
      },
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 400,
        height: 400,
      }),
    };

    const soloBytes: number[] = [];
    const coopBytes: number[] = [];
    const draftPicks: (1 | 2 | 3)[] = [];
    let pauseMenuOpens = 0;
    let muteToggles = 0;
    let touchResets = 0;
    let audioUnlocks = 0;

    const controller: NullSwarmInputController = Reflect.construct(
      NullSwarmInputController,
      [
        {
          stageEl: stageStub,
          unlockAudio: () => {
            audioUnlocks++;
          },
          onToggleMute: () => {
            muteToggles++;
          },
          resetTouchControls: () => {
            touchResets++;
          },
          isAnyModalOpen: () => false,
          isBlockingModalOpen: () => false,
          isSoloDraftOpen: () => false,
          isPaused: () => false,
          isCoopActive: () => false,
          isInCoopLobby: () => false,
          isCoopConnected: () => false,
          onOpenPauseMenu: () => {
            pauseMenuOpens++;
          },
          onTogglePause: () => {},
          onSubmitDraftPick: (choice: 1 | 2 | 3) => {
            draftPicks.push(choice);
          },
          onSendCoopInputByte: (byte: number) => {
            coopBytes.push(byte);
          },
          onEnqueueSoloInputByte: (byte: number) => {
            soloBytes.push(byte);
          },
        },
      ],
    );

    controller.attach();

    // Escape opens pause menu with both preventDefault and stopImmediatePropagation
    let prevented = false;
    let stopped = false;
    winTarget.dispatch('keydown', {
      code: 'Escape',
      repeat: false,
      target: null,
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation: () => {
        stopped = true;
      },
    });
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(pauseMenuOpens).toBe(1);

    // Movement keydown + keyup + touch mask fallback
    winTarget.dispatch('keydown', {
      code: 'KeyD',
      repeat: false,
      target: null,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
    // Keyboard takes priority while held; releasing KeyD falls back to touch mask
    controller.setTouchMoveMask(INPUT_UP);
    expect(soloBytes).toEqual([INPUT_RIGHT]);
    winTarget.dispatch('keyup', { code: 'KeyD' });
    expect(soloBytes).toEqual([INPUT_RIGHT, INPUT_UP]);

    // Edge triggers: dash, reboot, draft choice
    controller.triggerDash();
    controller.triggerReboot();
    controller.triggerDraftChoice(2);
    expect(soloBytes.slice(2)).toEqual([
      INPUT_UP | ACTION_DASH,
      INPUT_UP | ACTION_SYSTEM_REBOOT,
      INPUT_UP | (2 << ACTION_DRAFT_SHIFT),
    ]);

    // Mute and draft hotkey dispatch
    winTarget.dispatch('keydown', {
      code: 'KeyM',
      repeat: false,
      target: null,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
    winTarget.dispatch('keydown', {
      code: 'Digit3',
      repeat: false,
      target: null,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
    expect(muteToggles).toBe(1);
    expect(draftPicks).toEqual([3]);
    expect(audioUnlocks).toBeGreaterThan(0);

    // Window blur clears held inputs and resets touch controls
    winTarget.dispatch('blur', {});
    expect(touchResets).toBe(1);
    expect(soloBytes[soloBytes.length - 1]).toBe(0);

    // Mouse-steer preference toggles and persists
    expect(controller.isMouseSteerEnabled()).toBe(true);
    expect(controller.toggleMouseSteer()).toBe(false);
    expect(storage.get('nullswarm.input.mouseSteer')).toBe('0');
    expect(controller.toggleMouseSteer()).toBe(true);
    expect(storage.get('nullswarm.input.mouseSteer')).toBe('1');

    // Dispose detaches every registered listener
    controller.dispose();
    for (const set of winTarget.listeners.values()) {
      expect(set.size).toBe(0);
    }
    for (const set of stageTarget.listeners.values()) {
      expect(set.size).toBe(0);
    }
    for (const set of docTarget.listeners.values()) {
      expect(set.size).toBe(0);
    }
    expect(coopBytes).toEqual([]);
  });

  it('parses session URL query params and generates non-zero uint32 seeds', () => {
    expect(parseQuerySeed('?seed=42069')).toBe(42069);
    expect(parseQuerySeed('?seed=0')).toBeNull();
    expect(parseQuerySeed('?seed=-12')).toBeNull();
    expect(parseQuerySeed('?seed=abc')).toBeNull();
    expect(parseQuerySeed('')).toBeNull();

    expect(parseQueryRoom('?room=null-ab23')).toBe('null-ab23');
    expect(parseQueryRoom('?room=ab')).toBeNull();
    expect(parseQueryRoom('?room=bad!room')).toBeNull();
    expect(parseQueryRoom('')).toBeNull();

    expect(parseQueryAutostart('?autostart=1')).toBe(true);
    expect(parseQueryAutostart('?autostart=0')).toBe(false);
    expect(parseQueryAutostart('')).toBe(false);

    const seed = generateSeed();
    expect(seed).toBeGreaterThan(0);
    expect(seed).toBeLessThanOrEqual(0xffffffff);
  });
});
