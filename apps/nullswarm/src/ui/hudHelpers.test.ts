import { afterEach, describe, expect, it, vi } from 'vitest';
import { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import {
  ACTION_DASH,
  ACTION_SYSTEM_REBOOT,
  INPUT_DOWN,
  INPUT_EDGE_MASK,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
  PASSIVE_COOLDOWN_TRIM,
  PASSIVE_KERNEL_ARMOR,
  PASSIVE_MAGNET_COIL,
  PASSIVE_OVERCLOCK_SPEED,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  WEAPON_ARC_CONDUIT,
  WEAPON_COUNT,
  WEAPON_LOGIC_BOMB,
  WEAPON_METADATA,
  WEAPON_NANO_SEEKER,
  WEAPON_NULL_BEAM,
  WEAPON_ORBITING_BLADES,
  WEAPON_PULSE_SHARD,
} from '../game/sim/config.ts';
import type { NullSwarmCrateRevealHud, NullSwarmDraftOfferHud } from '../game/sim/config.ts';
import {
  STAGE_PICKER_OPTIONS,
  classifyNullSwarmHotkey,
  createGearIconSvg,
  createPassiveIconSvg,
  createStagePreviewSvg,
  createWeaponIconSvg,
  flushNullSwarmInputDelta,
  formatArsenalSummary,
  formatClock,
  getDraftEvolutionHint,
  mapKeyToMoveBit,
  normalizeLastSeenCrateTick,
  parseStageQueryParam,
  shouldTriggerCrateReveal,
} from './hudHelpers.ts';

interface FakeSvgNode {
  readonly ns: string;
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: FakeSvgNode[];
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeSvgNode) => FakeSvgNode;
}

function makeFakeSvgNode(ns: string, tag: string): FakeSvgNode {
  const attrs: Record<string, string> = {};
  const children: FakeSvgNode[] = [];
  return {
    ns,
    tag,
    attrs,
    children,
    setAttribute(k: string, v: string) {
      attrs[k] = v;
    },
    getAttribute(k: string) {
      return attrs[k] ?? null;
    },
    appendChild(child: FakeSvgNode) {
      children.push(child);
      return child;
    },
  };
}

describe('Null Swarm input delta flush & pause hotkey gating', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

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

    // Subsequent flush with no pending delta returns false in both co-op and solo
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
    ).toBe(false);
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
    ).toBe(false);
    expect(sentCoop).toEqual([INPUT_RIGHT | ACTION_DASH]);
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

  it('enforces hotkey priority matrix for editable targets, repeat events, blocking modals, and Escape', () => {
    const live = {
      repeat: false,
      isEditableTarget: false,
      isAnyModalOpen: false,
      isBlockingModalOpen: false,
      isSoloDraftOpen: false,
      paused: false,
    } as const;

    // Escape checks isAnyModalOpen before isEditableTarget
    expect(
      classifyNullSwarmHotkey({ ...live, code: 'Escape', isEditableTarget: true, isAnyModalOpen: false }),
    ).toEqual({ kind: 'open_pause_menu' });
    expect(
      classifyNullSwarmHotkey({ ...live, code: 'Escape', isAnyModalOpen: true }),
    ).toEqual({ kind: 'none' });

    // Editable target blocks mute, draft, pause, movement, dash, reboot
    for (const code of ['KeyM', 'Digit1', 'Space', 'KeyW', 'ShiftLeft', 'KeyR']) {
      expect(
        classifyNullSwarmHotkey({ ...live, code, isEditableTarget: true }),
      ).toEqual({ kind: 'none' });
    }

    // Blocking modal allows mute but suppresses draft/pause/move/dash/reboot
    expect(
      classifyNullSwarmHotkey({ ...live, code: 'KeyM', isBlockingModalOpen: true }),
    ).toEqual({ kind: 'toggle_mute' });
    for (const code of ['Digit1', 'Space', 'KeyA', 'ShiftLeft', 'KeyR']) {
      expect(
        classifyNullSwarmHotkey({ ...live, code, isBlockingModalOpen: true }),
      ).toEqual({ kind: 'none' });
    }

    // Repeat events: movement keys still classify as move, while edge/toggle keys return none
    expect(classifyNullSwarmHotkey({ ...live, code: 'KeyW', repeat: true })).toEqual({
      kind: 'move',
      moveBit: INPUT_UP,
    });
    for (const code of ['KeyM', 'Digit1', 'Digit2', 'Digit3', 'Space', 'ShiftLeft', 'KeyR']) {
      expect(classifyNullSwarmHotkey({ ...live, code, repeat: true })).toEqual({
        kind: 'none',
      });
    }

    // Unknown key returns none
    expect(classifyNullSwarmHotkey({ ...live, code: 'KeyZ' })).toEqual({ kind: 'none' });
  });

  it('maps all 8 WASD and Arrow keys to movement bits and returns 0 for non-movement codes', () => {
    expect(mapKeyToMoveBit('KeyW')).toBe(INPUT_UP);
    expect(mapKeyToMoveBit('ArrowUp')).toBe(INPUT_UP);
    expect(mapKeyToMoveBit('KeyS')).toBe(INPUT_DOWN);
    expect(mapKeyToMoveBit('ArrowDown')).toBe(INPUT_DOWN);
    expect(mapKeyToMoveBit('KeyA')).toBe(INPUT_LEFT);
    expect(mapKeyToMoveBit('ArrowLeft')).toBe(INPUT_LEFT);
    expect(mapKeyToMoveBit('KeyD')).toBe(INPUT_RIGHT);
    expect(mapKeyToMoveBit('ArrowRight')).toBe(INPUT_RIGHT);
    expect(mapKeyToMoveBit('Space')).toBe(0);
    expect(mapKeyToMoveBit('')).toBe(0);
  });

  it('parses all stage query aliases, whitespace/case variants, and exposes 4 stage picker options', () => {
    expect(STAGE_PICKER_OPTIONS.map((o) => o.id)).toEqual([
      STAGE_LAYOUT_CORRIDOR_H,
      STAGE_LAYOUT_CORRIDOR_V,
      STAGE_LAYOUT_OPEN_FIELD,
      STAGE_LAYOUT_RANDOM,
    ]);

    expect(parseStageQueryParam('?stage=0')).toBe(STAGE_LAYOUT_RANDOM);
    expect(parseStageQueryParam('?stage=RANDOM')).toBe(STAGE_LAYOUT_RANDOM);
    expect(parseStageQueryParam('?stage=1')).toBe(STAGE_LAYOUT_CORRIDOR_H);
    expect(parseStageQueryParam('?stage=h')).toBe(STAGE_LAYOUT_CORRIDOR_H);
    expect(parseStageQueryParam('?stage=corridor_h')).toBe(STAGE_LAYOUT_CORRIDOR_H);
    expect(parseStageQueryParam('?stage=  CoRrIdOr  ')).toBe(STAGE_LAYOUT_CORRIDOR_H);
    expect(parseStageQueryParam('?stage=2')).toBe(STAGE_LAYOUT_CORRIDOR_V);
    expect(parseStageQueryParam('?stage=v')).toBe(STAGE_LAYOUT_CORRIDOR_V);
    expect(parseStageQueryParam('?stage=corridor_v')).toBe(STAGE_LAYOUT_CORRIDOR_V);
    expect(parseStageQueryParam('?stage=3')).toBe(STAGE_LAYOUT_OPEN_FIELD);
    expect(parseStageQueryParam('?stage=open')).toBe(STAGE_LAYOUT_OPEN_FIELD);
    expect(parseStageQueryParam('?stage=open_field')).toBe(STAGE_LAYOUT_OPEN_FIELD);
    expect(parseStageQueryParam('?foo=1&stage=field&bar=2')).toBe(STAGE_LAYOUT_OPEN_FIELD);
    expect(parseStageQueryParam('')).toBeNull();
    expect(parseStageQueryParam('?stage=4')).toBeNull();
    expect(parseStageQueryParam('?stage=-1')).toBeNull();
  });

  it('formats simulation ticks as MM:SS clocks cleanly', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(-90)).toBe('00:00');
    expect(formatClock(30 * 5)).toBe('00:05');
    expect(formatClock(30 * 65)).toBe('01:05');
    expect(formatClock(30 * 300)).toBe('05:00');
  });

  it('formats arsenal summaries across empty, mixed, and fully evolved loadouts and builds exact synergy hints', () => {
    expect(formatArsenalSummary([], 0)).toBe('PULSE 1');
    expect(formatArsenalSummary([0, 0, 0, 0, 0, 0], 0)).toBe('PULSE 1');
    expect(formatArsenalSummary([3, 0, 2, 1, 0, 5], 0)).toBe('PULSE 3 · BLADE 2 · BEAM 1 · SEEK 5');

    const allEvolvedMask = 0x3f;
    expect(formatArsenalSummary([6, 6, 6, 6, 6, 6], allEvolvedMask)).toBe(
      WEAPON_METADATA.map((m) => `★ ${m.evolutionName}`).join(' · '),
    );

    // Passive matching multiple owned weapons joins them with ' / '
    const cdrOffer: NullSwarmDraftOfferHud = {
      choiceIndex: 1,
      cardId: WEAPON_COUNT + PASSIVE_COOLDOWN_TRIM,
      isWeapon: false,
      name: 'Cooldown Trim',
      shortName: 'CDR',
      currentLevel: 0,
      nextLevel: 1,
      overclock: false,
      summary: '-8% cooldown',
    };
    expect(getDraftEvolutionHint(cdrOffer, [0, 0, 0, 0, 0, 0], [0, 0, 0, 0])).toBe(
      'Evolves: Pulse Shard, Null Beam',
    );
    expect(getDraftEvolutionHint(cdrOffer, [4, 0, 0, 2, 0, 0], [0, 0, 0, 0])).toBe(
      'Synergy: PULSE -> Hyper Railburst / BEAM -> Void Lance',
    );

    // Speed passive matches both Orbiting Blades and Nano Seeker
    const spdOffer: NullSwarmDraftOfferHud = {
      ...cdrOffer,
      cardId: WEAPON_COUNT + PASSIVE_OVERCLOCK_SPEED,
    };
    expect(getDraftEvolutionHint(spdOffer, [0, 0, 1, 0, 0, 1], [0, 0, 0, 0])).toBe(
      'Synergy: BLADE -> Sawblade Halo / SEEK -> Swarm Barrage',
    );

    // Single-weapon passives: Kernel Armor -> Logic Bomb, Magnet Coil -> Arc Conduit
    const armorOffer: NullSwarmDraftOfferHud = {
      ...cdrOffer,
      cardId: WEAPON_COUNT + PASSIVE_KERNEL_ARMOR,
    };
    expect(getDraftEvolutionHint(armorOffer, [0, 0, 0, 0, 0, 0], [0, 0, 0, 0])).toBe(
      'Evolves: Logic Bomb',
    );
    const magOffer: NullSwarmDraftOfferHud = {
      ...cdrOffer,
      cardId: WEAPON_COUNT + PASSIVE_MAGNET_COIL,
    };
    expect(getDraftEvolutionHint(magOffer, [0, 3, 0, 0, 0, 0], [0, 0, 0, 0])).toBe(
      'Synergy: ARC -> Storm Singularity',
    );

    // Out-of-range weapon & passive cardIds return null
    const badWeaponOffer: NullSwarmDraftOfferHud = {
      ...cdrOffer,
      cardId: 99,
      isWeapon: true,
    };
    const badPassiveOffer: NullSwarmDraftOfferHud = {
      ...cdrOffer,
      cardId: WEAPON_COUNT + 99,
      isWeapon: false,
    };
    expect(getDraftEvolutionHint(badWeaponOffer, [1], [1])).toBeNull();
    expect(getDraftEvolutionHint(badPassiveOffer, [1], [1])).toBeNull();

    // Exact crate reveal boundary ticks (tick 0 with lastSeenTick -1, equal tick, earlier tick)
    const tickZeroReveal: NullSwarmCrateRevealHud = {
      tick: 0,
      slot: 1,
      evolvedWeaponId: WEAPON_ARC_CONDUIT,
      upgradedCardId: -1,
      headline: 'EVOLVED: Storm Singularity',
      detail: '12-chain super lightning',
    };
    expect(shouldTriggerCrateReveal(tickZeroReveal, 1, -1)).toBe(true);
    expect(shouldTriggerCrateReveal(tickZeroReveal, 1, 0)).toBe(false);
    expect(normalizeLastSeenCrateTick(100, 100, tickZeroReveal)).toBe(100);
    expect(normalizeLastSeenCrateTick(100, 150, tickZeroReveal)).toBe(100);
    expect(normalizeLastSeenCrateTick(100, 60, tickZeroReveal)).toBe(60);
    expect(normalizeLastSeenCrateTick(100, 60, null)).toBe(-1);
  });

  it('builds accessible inline SVG icons for all 6 weapons, 4 passives, 4 stage previews, and gear icon', () => {
    const createdNodes: FakeSvgNode[] = [];
    vi.stubGlobal('document', {
      createElementNS: (ns: string, tag: string) => {
        const node = makeFakeSvgNode(ns, tag);
        createdNodes.push(node);
        return node;
      },
    });

    const weaponIds = [
      WEAPON_PULSE_SHARD,
      WEAPON_ARC_CONDUIT,
      WEAPON_ORBITING_BLADES,
      WEAPON_NULL_BEAM,
      WEAPON_LOGIC_BOMB,
      WEAPON_NANO_SEEKER,
      99,
    ];
    for (const wid of weaponIds) {
      const svg = createWeaponIconSvg(wid, 'custom-w');
      expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.getAttribute('focusable')).toBe('false');
      expect(svg.getAttribute('class')).toBe('custom-w');
    }

    for (const pid of [0, 1, 2, 3, 99]) {
      const svg = createPassiveIconSvg(pid);
      expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(svg.getAttribute('class')).toBe('ns-icon-svg');
    }

    for (const layoutId of [
      STAGE_LAYOUT_CORRIDOR_H,
      STAGE_LAYOUT_CORRIDOR_V,
      STAGE_LAYOUT_OPEN_FIELD,
      STAGE_LAYOUT_RANDOM,
    ]) {
      const svg = createStagePreviewSvg(layoutId);
      expect(svg.getAttribute('viewBox')).toBe('0 0 64 36');
      expect(svg.getAttribute('class')).toBe('ns-stage-preview-svg');
    }

    const gear = createGearIconSvg();
    expect(gear.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(gear.getAttribute('class')).toBe('ns-ui-icon');
    expect(createdNodes.length).toBeGreaterThanOrEqual(40);
  });
});
