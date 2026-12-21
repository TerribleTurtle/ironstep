import {
  beginVirtualStick,
  createVirtualStickState,
  endVirtualStick,
  updateVirtualStick,
} from '@terribleturtles/ironstep/runtime';
import { describe, expect, it } from 'vitest';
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
  combineMoveMasks,
  computeMouseSteerMoveMask,
  computeStickMoveMask,
} from './TouchControls.ts';

describe('TouchControls 8-way virtual stick quantization', () => {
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

    // Priority: keyboard > touch > mouse
    expect(combineMoveMasks(INPUT_LEFT, INPUT_RIGHT, INPUT_UP)).toBe(INPUT_LEFT);
    expect(combineMoveMasks(0, INPUT_DOWN, INPUT_UP)).toBe(INPUT_DOWN);
    expect(combineMoveMasks(0, 0, INPUT_RIGHT | INPUT_UP)).toBe(INPUT_RIGHT | INPUT_UP);
    expect(combineMoveMasks(0, 0, 0)).toBe(0);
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

    state = endVirtualStick(state, 5);
    expect(state.active).toBe(false);
    expect(state.mask4).toBe(0);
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
