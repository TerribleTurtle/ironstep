import {
  beginVirtualStick,
  createVirtualStickState,
  endVirtualStick,
  updateVirtualStick,
} from '@terribleturtles/ironstep/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  PASSIVE_COOLDOWN_TRIM,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  WEAPON_COUNT,
  WEAPON_PULSE_SHARD,
} from '../game/sim/config.ts';
import {
  formatArsenalSummary,
  getDraftEvolutionHint,
  normalizeLastSeenCrateTick,
  parseStageQueryParam,
  shouldTriggerCrateReveal,
} from './hudHelpers.ts';
import {
  MOUSE_STEER_DEADZONE_PX,
  TOUCH_STICK_DEADZONE_PX,
  TouchControls,
  combineMoveMasks,
  computeMouseSteerMoveMask,
  computeStickMoveMask,
} from './TouchControls.ts';

interface FakePointerEventInit {
  readonly pointerId?: number;
  readonly pointerType?: string;
  readonly button?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly detail?: number;
}

interface FakeDomEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly detail: number;
  defaultPrevented: boolean;
  preventDefault: () => void;
}

interface FakeDomElement {
  readonly tag: string;
  className: string;
  type: string;
  textContent: string;
  disabled: boolean;
  readonly style: { transform: string };
  readonly attrs: Record<string, string>;
  readonly children: FakeDomElement[];
  readonly listeners: Map<string, Array<(evt: FakeDomEvent) => void>>;
  readonly capturedPointers: Set<number>;
  rect: { left: number; top: number; width: number; height: number };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeDomElement) => FakeDomElement;
  append: (...nodes: FakeDomElement[]) => void;
  addEventListener: (type: string, fn: (evt: FakeDomEvent) => void) => void;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  setPointerCapture: (id: number) => void;
  releasePointerCapture: (id: number) => void;
  hasPointerCapture: (id: number) => boolean;
  dispatch: (type: string, init?: FakePointerEventInit) => FakeDomEvent;
}

function createFakeElement(tag: string): FakeDomElement {
  const attrs: Record<string, string> = {};
  const children: FakeDomElement[] = [];
  const listeners = new Map<string, Array<(evt: FakeDomEvent) => void>>();
  const capturedPointers = new Set<number>();

  const el: FakeDomElement = {
    tag,
    className: '',
    type: '',
    textContent: '',
    disabled: false,
    style: { transform: '' },
    attrs,
    children,
    listeners,
    capturedPointers,
    rect: { left: 0, top: 0, width: 220, height: 180 },
    setAttribute(k: string, v: string) {
      attrs[k] = v;
    },
    getAttribute(k: string) {
      return attrs[k] ?? null;
    },
    appendChild(child: FakeDomElement) {
      children.push(child);
      return child;
    },
    append(...nodes: FakeDomElement[]) {
      children.push(...nodes);
    },
    addEventListener(type: string, fn: (evt: FakeDomEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    getBoundingClientRect() {
      return el.rect;
    },
    setPointerCapture(id: number) {
      capturedPointers.add(id);
    },
    releasePointerCapture(id: number) {
      capturedPointers.delete(id);
    },
    hasPointerCapture(id: number) {
      return capturedPointers.has(id);
    },
    dispatch(type: string, init: FakePointerEventInit = {}) {
      const evt: FakeDomEvent = {
        pointerId: init.pointerId ?? 1,
        pointerType: init.pointerType ?? 'touch',
        button: init.button ?? 0,
        clientX: init.clientX ?? 0,
        clientY: init.clientY ?? 0,
        detail: init.detail ?? 0,
        defaultPrevented: false,
        preventDefault() {
          evt.defaultPrevented = true;
        },
      };
      for (const fn of listeners.get(type) ?? []) {
        fn(evt);
      }
      return evt;
    },
  };
  return el;
}

describe('TouchControls 8-way virtual stick quantization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns 0 inside deadzone and maps all 8 directions cleanly', () => {
    expect(computeStickMoveMask(0, 0)).toBe(0);
    expect(computeStickMoveMask(TOUCH_STICK_DEADZONE_PX - 1, 0)).toBe(0);
    expect(computeStickMoveMask(0, -(TOUCH_STICK_DEADZONE_PX - 1))).toBe(0);

    expect(computeStickMoveMask(30, 0)).toBe(INPUT_RIGHT);
    expect(computeStickMoveMask(30, 30)).toBe(INPUT_RIGHT | INPUT_DOWN);
    expect(computeStickMoveMask(0, 30)).toBe(INPUT_DOWN);
    expect(computeStickMoveMask(-30, 30)).toBe(INPUT_LEFT | INPUT_DOWN);
    expect(computeStickMoveMask(-30, 0)).toBe(INPUT_LEFT);
    expect(computeStickMoveMask(-30, -30)).toBe(INPUT_LEFT | INPUT_UP);
    expect(computeStickMoveMask(0, -30)).toBe(INPUT_UP);
    expect(computeStickMoveMask(30, -30)).toBe(INPUT_RIGHT | INPUT_UP);

    // Exact diagonal deadzone boundary: hypot(7, 7) = 9.899 < 10 -> 0; hypot(8, 8) = 11.31 >= 10 -> diagonal
    expect(computeStickMoveMask(7, 7)).toBe(0);
    expect(computeStickMoveMask(8, 8)).toBe(INPUT_RIGHT | INPUT_DOWN);
    // Custom deadzone respected
    expect(computeStickMoveMask(20, 0, 25)).toBe(0);
    expect(computeStickMoveMask(25, 0, 25)).toBe(INPUT_RIGHT);
  });

  it('quantizes hold-mouse-to-move relative to arena center and composes input priorities cleanly', () => {
    const rect = { left: 100, top: 50, width: 1000, height: 600 };
    // Center is (600, 350)
    expect(computeMouseSteerMoveMask(600, 350, rect)).toBe(0);
    expect(computeMouseSteerMoveMask(600 + MOUSE_STEER_DEADZONE_PX - 1, 350, rect)).toBe(0);
    expect(computeMouseSteerMoveMask(750, 350, rect)).toBe(INPUT_RIGHT);
    expect(computeMouseSteerMoveMask(600, 200, rect)).toBe(INPUT_UP);
    expect(computeMouseSteerMoveMask(450, 500, rect)).toBe(INPUT_LEFT | INPUT_DOWN);
    expect(computeMouseSteerMoveMask(750, 350, { left: 0, top: 0, width: 0, height: 0 })).toBe(0);

    // Non-finite pointer coords & negative dimensions safely return 0
    expect(computeMouseSteerMoveMask(Number.NaN, 350, rect)).toBe(0);
    expect(computeMouseSteerMoveMask(600, Number.POSITIVE_INFINITY, rect)).toBe(0);
    expect(computeMouseSteerMoveMask(750, 350, { left: 0, top: 0, width: -10, height: 100 })).toBe(0);

    // Priority: keyboard > touch > mouse, and masks out non-movement high bits
    expect(combineMoveMasks(INPUT_LEFT, INPUT_RIGHT, INPUT_UP)).toBe(INPUT_LEFT);
    expect(combineMoveMasks(0, INPUT_DOWN, INPUT_UP)).toBe(INPUT_DOWN);
    expect(combineMoveMasks(0, 0, INPUT_RIGHT | INPUT_UP)).toBe(INPUT_RIGHT | INPUT_UP);
    expect(combineMoveMasks(0, 0, 0)).toBe(0);
    expect(combineMoveMasks(0xf0 | INPUT_UP, INPUT_DOWN, 0)).toBe(INPUT_UP);
    expect(combineMoveMasks(0xf0, INPUT_DOWN, 0)).toBe(INPUT_DOWN);
  });

  it('tracks floating leash-follow virtual stick origin and resets cleanly on release', () => {
    const cfg = {
      mode: 'floating' as const,
      maxRadiusPx: 36,
      deadzonePx: TOUCH_STICK_DEADZONE_PX,
      leashFollow: true,
    };
    const bounds = { minX: 36, minY: 36, maxX: 184, maxY: 144 };
    let state = createVirtualStickState();
    state = beginVirtualStick(state, 5, 70, 90, cfg, bounds);
    expect(state.active).toBe(true);
    expect(state.originX).toBe(70);
    expect(state.originY).toBe(90);
    expect(state.mask4).toBe(0);

    // Drag beyond 36px leash pulls origin smoothly and maps to INPUT_RIGHT
    state = updateVirtualStick(state, 5, 150, 90, cfg, bounds);
    expect(state.originX).toBeCloseTo(114, 5);
    expect(state.knobX).toBeCloseTo(36, 5);
    expect(state.mask4).toBe(INPUT_RIGHT);

    // Drag far beyond bounds clamps originX cleanly to bounds.maxX (184)
    state = updateVirtualStick(state, 5, 400, 90, cfg, bounds);
    expect(state.originX).toBeCloseTo(184, 5);
    expect(state.knobX).toBeCloseTo(36, 5);
    expect(state.mask4).toBe(INPUT_RIGHT);

    state = endVirtualStick(state, 5);
    expect(state.active).toBe(false);
    expect(state.mask4).toBe(0);
  });

  it('handles multi-touch isolation, pointercancel/lostpointercapture, and Dash/Reboot action buttons', () => {
    const created: FakeDomElement[] = [];
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        const el = createFakeElement(tag);
        created.push(el);
        return el;
      },
    });

    const moveMasks: number[] = [];
    let dashCount = 0;
    let rebootCount = 0;

    const controls = new TouchControls({
      onMoveMaskChange: (m) => moveMasks.push(m),
      onDash: () => {
        dashCount += 1;
      },
      onReboot: () => {
        rebootCount += 1;
      },
    });

    const stickPad = created.find((e) => e.className === 'ns-touch-stick');
    const dashBtn = created.find((e) => e.className.includes('ns-touch-btn-dash'));
    const rebootBtn = created.find((e) => e.className.includes('ns-touch-btn-reboot'));
    expect(stickPad).toBeDefined();
    expect(dashBtn).toBeDefined();
    expect(rebootBtn).toBeDefined();
    if (stickPad === undefined || dashBtn === undefined || rebootBtn === undefined) return;

    // Right-click (button 2) on stick pad is ignored
    stickPad.dispatch('pointerdown', { pointerId: 9, pointerType: 'mouse', button: 2, clientX: 80, clientY: 80 });
    expect(stickPad.getAttribute('data-active')).toBe('false');
    expect(moveMasks).toEqual([]);

    // Primary touch pointerId=1 engages stick
    stickPad.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', button: 0, clientX: 80, clientY: 80 });
    expect(stickPad.getAttribute('data-active')).toBe('true');
    expect(stickPad.capturedPointers.has(1)).toBe(true);

    // Move right beyond deadzone -> emits INPUT_RIGHT once; second move still right emits no duplicate
    stickPad.dispatch('pointermove', { pointerId: 1, clientX: 110, clientY: 80 });
    stickPad.dispatch('pointermove', { pointerId: 1, clientX: 120, clientY: 80 });
    expect(moveMasks).toEqual([INPUT_RIGHT]);

    // Second concurrent touch pointerId=2 MUST NOT steal, move, or cancel pointerId=1
    stickPad.dispatch('pointerdown', { pointerId: 2, clientX: 40, clientY: 40 });
    stickPad.dispatch('pointermove', { pointerId: 2, clientX: 40, clientY: 160 });
    stickPad.dispatch('pointercancel', { pointerId: 2 });
    stickPad.dispatch('pointerup', { pointerId: 2 });
    expect(stickPad.getAttribute('data-active')).toBe('true');
    expect(moveMasks).toEqual([INPUT_RIGHT]);

    // pointercancel on active pointerId=1 cleanly resets stick, releases capture, and emits 0
    stickPad.dispatch('pointercancel', { pointerId: 1 });
    expect(stickPad.getAttribute('data-active')).toBe('false');
    expect(stickPad.capturedPointers.has(1)).toBe(false);
    expect(moveMasks).toEqual([INPUT_RIGHT, 0]);

    // Calling reset() while idle emits zero duplicate callbacks
    controls.reset();
    expect(moveMasks).toEqual([INPUT_RIGHT, 0]);

    // lostpointercapture also resets cleanly
    stickPad.dispatch('pointerdown', { pointerId: 3, clientX: 80, clientY: 80 });
    stickPad.dispatch('pointermove', { pointerId: 3, clientX: 80, clientY: 40 });
    expect(moveMasks).toEqual([INPUT_RIGHT, 0, INPUT_UP]);
    stickPad.dispatch('lostpointercapture', { pointerId: 3 });
    expect(stickPad.getAttribute('data-active')).toBe('false');
    expect(moveMasks).toEqual([INPUT_RIGHT, 0, INPUT_UP, 0]);

    // Action buttons: primary pointerdown fires; secondary mouse button ignored; keyboard click (detail=0) fires; mouse click (detail=1) does NOT double-fire
    dashBtn.dispatch('pointerdown', { pointerType: 'mouse', button: 2 });
    dashBtn.dispatch('pointerdown', { pointerType: 'touch', button: 0 });
    dashBtn.dispatch('click', { detail: 1 });
    dashBtn.dispatch('click', { detail: 0 });
    expect(dashCount).toBe(2);

    rebootBtn.dispatch('pointerdown', { pointerType: 'mouse', button: 2 });
    rebootBtn.dispatch('pointerdown', { pointerType: 'touch', button: 0 });
    rebootBtn.dispatch('click', { detail: 1 });
    rebootBtn.dispatch('click', { detail: 0 });
    expect(rebootCount).toBe(2);

    // updateState updates Dash ready/cooldown label & Reboot charges / Endless Victory toggle
    controls.updateState(15, 2, false);
    expect(dashBtn.textContent).toBe('DASH…');
    expect(dashBtn.getAttribute('data-ready')).toBe('false');
    expect(rebootBtn.textContent).toBe('REBOOT (2)');
    expect(rebootBtn.disabled).toBe(false);

    controls.updateState(0, 0, false);
    expect(dashBtn.textContent).toBe('DASH');
    expect(dashBtn.getAttribute('data-ready')).toBe('true');
    expect(rebootBtn.textContent).toBe('REBOOT (0)');
    expect(rebootBtn.disabled).toBe(true);

    controls.updateState(0, 0, true);
    expect(rebootBtn.textContent).toBe('ENDLESS');
    expect(rebootBtn.disabled).toBe(false);
  });
});

describe('Wave 5 HUD helpers (stage query, crate reveal trigger, evolution hints & arsenal)', () => {
  it('parses stage query parameters and rejects unknown values', () => {
    expect(parseStageQueryParam('?stage=corridor')).toBe(STAGE_LAYOUT_CORRIDOR_H);
    expect(parseStageQueryParam('?stage=shaft')).toBe(STAGE_LAYOUT_CORRIDOR_V);
    expect(parseStageQueryParam('?stage=field')).toBe(STAGE_LAYOUT_OPEN_FIELD);
    expect(parseStageQueryParam('?stage=random')).toBe(STAGE_LAYOUT_RANDOM);
    expect(parseStageQueryParam('?stage=2')).toBe(STAGE_LAYOUT_CORRIDOR_V);
    expect(parseStageQueryParam('?seed=1337')).toBeNull();
    expect(parseStageQueryParam('?stage=unknown')).toBeNull();
  });

  it('triggers Supply Crate reveals only once per local-slot tick and formats evolved arsenal', () => {
    const reveal = {
      tick: 1200,
      slot: 1,
      evolvedWeaponId: WEAPON_PULSE_SHARD,
      upgradedCardId: -1,
      headline: 'EVOLVED: Hyper Railburst',
      detail: '5-bolt heavy kinetic fan with massive knockback',
    };
    expect(shouldTriggerCrateReveal(null, 1, -1)).toBe(false);
    expect(shouldTriggerCrateReveal(reveal, 2, -1)).toBe(false);
    expect(shouldTriggerCrateReveal(reveal, 1, -1)).toBe(true);
    expect(shouldTriggerCrateReveal(reveal, 1, 1200)).toBe(false);

    // Rewind watermark clamp prevents earlier already-seen crates from re-popping after Reboot
    const earlierReveal = { ...reveal, tick: 500 };
    const clamped = normalizeLastSeenCrateTick(1200, 930, earlierReveal);
    expect(clamped).toBe(930);
    expect(shouldTriggerCrateReveal(earlierReveal, 1, clamped)).toBe(false);
    expect(shouldTriggerCrateReveal({ ...reveal, tick: 960 }, 1, clamped)).toBe(true);
    expect(normalizeLastSeenCrateTick(1200, 930, null)).toBe(-1);

    expect(formatArsenalSummary([6, 2, 0, 0, 0, 0], 1 << WEAPON_PULSE_SHARD)).toBe(
      '★ Hyper Railburst · ARC 2',
    );
    expect(formatArsenalSummary([0, 0, 0, 0, 0, 0], 0)).toBe('PULSE 1');
  });

  it('produces evolution synergy hints for weapons and matching passives', () => {
    const weaponOffer = {
      choiceIndex: 1 as const,
      cardId: WEAPON_PULSE_SHARD,
      isWeapon: true,
      name: 'Pulse Shard',
      shortName: 'PULSE',
      currentLevel: 5,
      nextLevel: 6,
      overclock: false,
      summary: 'Rapid auto-aim bolts',
    };
    expect(getDraftEvolutionHint(weaponOffer, [5, 0, 0, 0, 0, 0], [0, 0, 0, 0])).toContain(
      'Cooldown Trim -> Hyper Railburst',
    );
    expect(getDraftEvolutionHint(weaponOffer, [5, 0, 0, 0, 0, 0], [0, 0, 0, 1])).toContain(
      'Crate Evo Ready at Lv6',
    );

    const passiveOffer = {
      choiceIndex: 2 as const,
      cardId: WEAPON_COUNT + PASSIVE_COOLDOWN_TRIM,
      isWeapon: false,
      name: 'Cooldown Trim',
      shortName: 'CDR',
      currentLevel: 0,
      nextLevel: 1,
      overclock: false,
      summary: '-8% weapon cycle cooldown',
    };
    expect(getDraftEvolutionHint(passiveOffer, [3, 0, 0, 0, 0, 0], [0, 0, 0, 0])).toContain(
      'PULSE -> Hyper Railburst',
    );
  });
});
