import type { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import {
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  PASSIVE_METADATA,
  SIM_TICK_HZ,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  WEAPON_COUNT,
  WEAPON_METADATA,
} from '../game/sim/config.ts';
import type {
  NullSwarmCrateRevealHud,
  NullSwarmDraftOfferHud,
  StageLayoutId,
} from '../game/sim/config.ts';

const SVG_NS = 'http://www.w3.org/2000/svg' as const;

export interface StagePickerOption {
  readonly id: StageLayoutId;
  readonly name: string;
  readonly tag: string;
  readonly description: string;
}

export const STAGE_PICKER_OPTIONS: readonly StagePickerOption[] = [
  {
    id: STAGE_LAYOUT_CORRIDOR_H,
    name: 'Horizontal Corridor',
    tag: '22-Tile Gallery · Endless X',
    description: 'Steel bulkhead corridor that funnels swarms into lethal horizontal crossfire.',
  },
  {
    id: STAGE_LAYOUT_CORRIDOR_V,
    name: 'Vertical Shaft',
    tag: '22-Tile Drop · Endless Y',
    description: 'Deep reactor shaft built for vertical kiting, beam sweeps, and choke-point mines.',
  },
  {
    id: STAGE_LAYOUT_OPEN_FIELD,
    name: 'Open Field',
    tag: 'Endless 2D · Seeded Pillars',
    description: 'Unbounded vault expanse with cover monoliths and 360-degree swarm encirclements.',
  },
  {
    id: STAGE_LAYOUT_RANDOM,
    name: 'Random Sector',
    tag: 'Seed-Derived Layout',
    description: 'Deterministically picks Corridor, Shaft, or Open Field from your run seed.',
  },
] as const;

/** Parse optional `?stage=` URL query param (`corridor`, `shaft`, `field`, `random`, or `0..3`). */
export function parseStageQueryParam(search: string): StageLayoutId | null {
  try {
    const raw = new URLSearchParams(search).get('stage');
    if (raw === null) return null;
    switch (raw.trim().toLowerCase()) {
      case '0':
      case 'random':
        return STAGE_LAYOUT_RANDOM;
      case '1':
      case 'h':
      case 'corridor':
      case 'corridor_h':
        return STAGE_LAYOUT_CORRIDOR_H;
      case '2':
      case 'v':
      case 'shaft':
      case 'corridor_v':
        return STAGE_LAYOUT_CORRIDOR_V;
      case '3':
      case 'open':
      case 'field':
      case 'open_field':
        return STAGE_LAYOUT_OPEN_FIELD;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Return true iff `reveal` is a new local-slot Supply Crate reveal not yet displayed. */
export function shouldTriggerCrateReveal(
  reveal: NullSwarmCrateRevealHud | null,
  localSlot: number,
  lastSeenTick: number,
): boolean {
  if (reveal === null) return false;
  if (reveal.slot !== localSlot) return false;
  return reveal.tick > lastSeenTick;
}

/**
 * Normalize `lastSeenCrateTick` across System Reboot rollbacks:
 * - If no crate has ever been opened in the current timeline (`reveal === null`), reset to `-1`.
 * - If `currentTick < lastSeenTick` (after a rewind), clamp to `currentTick` so earlier
 *   already-seen crates in the rewound snapshot do NOT re-trigger while newly collected crates do.
 */
export function normalizeLastSeenCrateTick(
  lastSeenTick: number,
  currentTick: number,
  reveal: NullSwarmCrateRevealHud | null,
): number {
  if (reveal === null) return -1;
  if (currentTick < lastSeenTick) return currentTick;
  return lastSeenTick;
}

/** Format a simulation tick count as `MM:SS` using `SIM_TICK_HZ`. */
export function formatClock(ticks: number): string {
  const totalSec = Math.max(0, Math.floor(ticks / SIM_TICK_HZ));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/** Populate a button with a plain text label and optional `<kbd class="ns-kbd">` shortcut badge. */
export function setBtnLabelWithKbd(
  btn: HTMLButtonElement,
  label: string,
  kbdHint?: string,
): void {
  btn.replaceChildren();
  btn.append(document.createTextNode(label));
  if (kbdHint !== undefined && kbdHint.length > 0) {
    const kbd = document.createElement('kbd');
    kbd.className = 'ns-kbd';
    kbd.textContent = kbdHint;
    btn.append(document.createTextNode(' '), kbd);
  }
}

/** Format a compact readable arsenal summary, elevating evolved super-weapons with a star prefix. */
export function formatArsenalSummary(
  weaponLevels: readonly number[],
  evolvedWeaponMask: number,
): string {
  const owned: string[] = [];
  for (let w = 0; w < WEAPON_METADATA.length; w++) {
    const lvl = weaponLevels[w] ?? 0;
    const meta = WEAPON_METADATA[w];
    if (lvl > 0 && meta !== undefined) {
      const isEvolved = (evolvedWeaponMask & (1 << w)) !== 0;
      owned.push(isEvolved ? `★ ${meta.evolutionName}` : `${meta.shortName} ${lvl}`);
    }
  }
  return owned.length > 0 ? owned.join(' · ') : 'PULSE 1';
}

/** Build a short evolution synergy cue for draft cards so players know crate pairs upfront. */
export function getDraftEvolutionHint(
  offer: NullSwarmDraftOfferHud,
  weaponLevels: readonly number[],
  passiveLevels: readonly number[],
): string | null {
  if (offer.isWeapon) {
    const meta = WEAPON_METADATA[offer.cardId];
    if (meta === undefined) return null;
    const passiveMeta = PASSIVE_METADATA[meta.evolutionPassiveId];
    if (passiveMeta === undefined) return null;
    const hasPassive = (passiveLevels[meta.evolutionPassiveId] ?? 0) > 0;
    return hasPassive
      ? `Crate Evo Ready at Lv6 (+ ${passiveMeta.name}) -> ${meta.evolutionName}`
      : `Evolves at Lv6 + ${passiveMeta.name} -> ${meta.evolutionName}`;
  }

  const passiveId = offer.cardId - WEAPON_COUNT;
  if (passiveId < 0 || passiveId >= PASSIVE_METADATA.length) return null;
  const matchedNames: string[] = [];
  for (let w = 0; w < WEAPON_METADATA.length; w++) {
    const meta = WEAPON_METADATA[w];
    if (meta === undefined || meta.evolutionPassiveId !== passiveId) continue;
    const owned = (weaponLevels[w] ?? 0) > 0;
    if (owned) {
      matchedNames.push(`${meta.shortName} -> ${meta.evolutionName}`);
    }
  }
  if (matchedNames.length > 0) {
    return `Synergy: ${matchedNames.join(' / ')}`;
  }
  const fallbackTargets = WEAPON_METADATA.filter(
    (m) => m.evolutionPassiveId === passiveId,
  ).map((m) => m.name);
  return fallbackTargets.length > 0
    ? `Evolves: ${fallbackTargets.join(', ')}`
    : null;
}

/**
 * Safari fallback for `<dialog closedby="any">`: closes only when BOTH pointerdown and
 * pointerup land outside the dialog bounding box (prevents drag-select dismissal).
 */
export function bindDialogLightDismissFallback(dialog: HTMLDialogElement): void {
  if ('closedBy' in HTMLDialogElement.prototype) {
    return;
  }
  const isOutside = (e: PointerEvent): boolean => {
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e) && dialog.open) {
      dialog.close();
    }
    pressedOutside = false;
  });
}

function createSvgRoot(viewBox: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className);
  return svg;
}

function appendSvgEl(
  parent: SVGElement,
  tag: 'path' | 'circle' | 'rect' | 'polygon' | 'line',
  attrs: Readonly<Record<string, string>>,
): void {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  parent.appendChild(el);
}

/** Crisp geometric inline SVG glyph for each of the 6 cyber weapons (`0..5`). */
export function createWeaponIconSvg(weaponId: number, className = 'ns-icon-svg'): SVGSVGElement {
  const svg = createSvgRoot('0 0 24 24', className);
  switch (weaponId) {
    case 0: // Pulse Shard — angled kinetic bolt
      appendSvgEl(svg, 'polygon', {
        points: '4,14 14,4 20,4 13,11 19,11 9,20 11,14',
        fill: 'currentColor',
      });
      break;
    case 1: // Arc Conduit — forked lightning
      appendSvgEl(svg, 'path', {
        d: 'M13 2L5 13h6l-2 9 10-12h-6l2-8z',
        fill: 'currentColor',
      });
      break;
    case 2: // Orbiting Blades — saw ring
      appendSvgEl(svg, 'circle', {
        cx: '12',
        cy: '12',
        r: '7.5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.2',
        'stroke-dasharray': '4 2.5',
      });
      appendSvgEl(svg, 'circle', { cx: '12', cy: '12', r: '3', fill: 'currentColor' });
      break;
    case 3: // Null Beam — piercing corridor lance
      appendSvgEl(svg, 'rect', { x: '2', y: '10', width: '20', height: '4', rx: '2', fill: 'currentColor' });
      appendSvgEl(svg, 'polygon', { points: '17,6 23,12 17,18', fill: 'currentColor' });
      break;
    case 4: // Logic Bomb — radial blast core
      appendSvgEl(svg, 'circle', { cx: '12', cy: '13', r: '6', fill: 'currentColor' });
      appendSvgEl(svg, 'path', {
        d: 'M12 3v3M17 5l-2 2M7 5l2 2',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
      });
      break;
    case 5: // Nano Seeker — homing missile trio
      appendSvgEl(svg, 'polygon', { points: '12,3 17,13 12,10 7,13', fill: 'currentColor' });
      appendSvgEl(svg, 'polygon', { points: '6,12 10,20 6,18 2,20', fill: 'currentColor', opacity: '0.78' });
      appendSvgEl(svg, 'polygon', { points: '18,12 22,20 18,18 14,20', fill: 'currentColor', opacity: '0.78' });
      break;
    default:
      appendSvgEl(svg, 'circle', { cx: '12', cy: '12', r: '6', fill: 'currentColor' });
      break;
  }
  return svg;
}

/** Crisp geometric inline SVG glyph for each of the 4 passive mods (`0..3`). */
export function createPassiveIconSvg(passiveId: number, className = 'ns-icon-svg'): SVGSVGElement {
  const svg = createSvgRoot('0 0 24 24', className);
  switch (passiveId) {
    case 0: // Overclock Servos — double chevron speed
      appendSvgEl(svg, 'path', {
        d: 'M5 6l6 6-6 6M13 6l6 6-6 6',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.4',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      });
      break;
    case 1: // Kernel Armor — shield plate
      appendSvgEl(svg, 'path', {
        d: 'M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.2',
      });
      appendSvgEl(svg, 'path', {
        d: 'M12 8v8M8 12h8',
        stroke: 'currentColor',
        'stroke-width': '2',
      });
      break;
    case 2: // Magnet Coil — U-magnet
      appendSvgEl(svg, 'path', {
        d: 'M6 5v7a6 6 0 0 0 12 0V5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.6',
        'stroke-linecap': 'round',
      });
      appendSvgEl(svg, 'rect', { x: '4.5', y: '3', width: '3', height: '3', fill: 'currentColor' });
      appendSvgEl(svg, 'rect', { x: '16.5', y: '3', width: '3', height: '3', fill: 'currentColor' });
      break;
    case 3: // Cooldown Trim — clock dial
      appendSvgEl(svg, 'circle', {
        cx: '12',
        cy: '12',
        r: '8',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.2',
      });
      appendSvgEl(svg, 'path', {
        d: 'M12 7v5l3.5 2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.2',
        'stroke-linecap': 'round',
      });
      break;
    default:
      appendSvgEl(svg, 'circle', { cx: '12', cy: '12', r: '6', fill: 'currentColor' });
      break;
  }
  return svg;
}

/** Mini architectural preview thumbnail for each Stage Picker card. */
export function createStagePreviewSvg(layoutId: StageLayoutId): SVGSVGElement {
  const svg = createSvgRoot('0 0 64 36', 'ns-stage-preview-svg');
  appendSvgEl(svg, 'rect', {
    x: '1',
    y: '1',
    width: '62',
    height: '34',
    rx: '4',
    fill: '#11131a',
    stroke: '#334155',
    'stroke-width': '1.2',
  });
  if (layoutId === STAGE_LAYOUT_CORRIDOR_H) {
    appendSvgEl(svg, 'rect', { x: '2', y: '2', width: '60', height: '7', fill: '#1e2433' });
    appendSvgEl(svg, 'rect', { x: '2', y: '27', width: '60', height: '7', fill: '#1e2433' });
    appendSvgEl(svg, 'line', { x1: '2', y1: '9', x2: '62', y2: '9', stroke: '#f59e0b', 'stroke-width': '1.2' });
    appendSvgEl(svg, 'line', { x1: '2', y1: '27', x2: '62', y2: '27', stroke: '#f59e0b', 'stroke-width': '1.2' });
    appendSvgEl(svg, 'rect', { x: '16', y: '14', width: '6', height: '6', fill: '#475569' });
    appendSvgEl(svg, 'rect', { x: '42', y: '16', width: '6', height: '6', fill: '#475569' });
    appendSvgEl(svg, 'circle', { cx: '32', cy: '18', r: '2.5', fill: '#f8fafc' });
  } else if (layoutId === STAGE_LAYOUT_CORRIDOR_V) {
    appendSvgEl(svg, 'rect', { x: '2', y: '2', width: '16', height: '32', fill: '#1e2433' });
    appendSvgEl(svg, 'rect', { x: '46', y: '2', width: '16', height: '32', fill: '#1e2433' });
    appendSvgEl(svg, 'line', { x1: '18', y1: '2', x2: '18', y2: '34', stroke: '#f59e0b', 'stroke-width': '1.2' });
    appendSvgEl(svg, 'line', { x1: '46', y1: '2', x2: '46', y2: '34', stroke: '#f59e0b', 'stroke-width': '1.2' });
    appendSvgEl(svg, 'rect', { x: '24', y: '7', width: '5', height: '5', fill: '#475569' });
    appendSvgEl(svg, 'rect', { x: '35', y: '23', width: '5', height: '5', fill: '#475569' });
    appendSvgEl(svg, 'circle', { cx: '32', cy: '18', r: '2.5', fill: '#f8fafc' });
  } else if (layoutId === STAGE_LAYOUT_OPEN_FIELD) {
    appendSvgEl(svg, 'rect', { x: '11', y: '7', width: '6', height: '6', fill: '#475569' });
    appendSvgEl(svg, 'rect', { x: '46', y: '8', width: '6', height: '6', fill: '#475569' });
    appendSvgEl(svg, 'rect', { x: '15', y: '23', width: '6', height: '6', fill: '#475569' });
    appendSvgEl(svg, 'rect', { x: '44', y: '22', width: '6', height: '6', fill: '#475569' });
    appendSvgEl(svg, 'circle', { cx: '32', cy: '18', r: '9', fill: 'none', stroke: '#f59e0b', 'stroke-width': '1', 'stroke-dasharray': '3 3', opacity: '0.6' });
    appendSvgEl(svg, 'circle', { cx: '32', cy: '18', r: '2.5', fill: '#f8fafc' });
  } else {
    appendSvgEl(svg, 'path', {
      d: 'M26 14c0-3 2.5-5 6-5s6 2 6 5c0 2.4-2 3.6-4 4.7-1.3.7-2 1.4-2 2.8',
      fill: 'none',
      stroke: '#f59e0b',
      'stroke-width': '2.4',
      'stroke-linecap': 'round',
    });
    appendSvgEl(svg, 'circle', { cx: '32', cy: '26.5', r: '1.8', fill: '#f59e0b' });
  }
  return svg;
}

export function createGearIconSvg(): SVGSVGElement {
  const svg = createSvgRoot('0 0 24 24', 'ns-ui-icon');
  appendSvgEl(svg, 'circle', {
    cx: '12',
    cy: '12',
    r: '3.2',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
  });
  appendSvgEl(svg, 'path', {
    d: 'M12 2.5v2.4M12 19.1v2.4M4.9 4.9l1.7 1.7M17.4 17.4l1.7 1.7M2.5 12h2.4M19.1 12h2.4M4.9 19.1l1.7-1.7M17.4 6.6l1.7-1.7',
    stroke: 'currentColor',
    'stroke-width': '2.1',
    'stroke-linecap': 'round',
  });
  return svg;
}

export function mapKeyToMoveBit(code: string): number {
  switch (code) {
    case 'KeyW':
    case 'ArrowUp':
      return INPUT_UP;
    case 'KeyS':
    case 'ArrowDown':
      return INPUT_DOWN;
    case 'KeyA':
    case 'ArrowLeft':
      return INPUT_LEFT;
    case 'KeyD':
    case 'ArrowRight':
      return INPUT_RIGHT;
    default:
      return 0;
  }
}

export interface NullSwarmInputFlushTarget {
  readonly isCoopActive: boolean;
  readonly isInCoopLobby: boolean;
  readonly isCoopConnected: boolean;
  readonly sendCoopInputByte: (byte: number) => void;
  readonly enqueueSoloInputByte: (byte: number) => void;
}

/**
 * Flush pending held/edge input bits ONLY when the target session can accept input.
 * Checking co-op lobby/connection readiness BEFORE `tracker.flush()` preserves pending
 * held/edge deltas instead of silently consuming and dropping them.
 */
export function flushNullSwarmInputDelta(
  tracker: InputDeltaTracker,
  target: NullSwarmInputFlushTarget,
): boolean {
  if (target.isCoopActive) {
    if (target.isInCoopLobby || !target.isCoopConnected) {
      return false;
    }
    const byte = tracker.flush();
    if (byte === null) return false;
    target.sendCoopInputByte(byte);
    return true;
  }
  const byte = tracker.flush();
  if (byte === null) return false;
  target.enqueueSoloInputByte(byte);
  return true;
}

export type NullSwarmHotkeyAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'open_pause_menu' }
  | { readonly kind: 'toggle_mute' }
  | { readonly kind: 'draft_pick'; readonly choice: 1 | 2 | 3 }
  | { readonly kind: 'move'; readonly moveBit: number }
  | { readonly kind: 'dash' }
  | { readonly kind: 'reboot' }
  | { readonly kind: 'toggle_pause' };

export interface NullSwarmHotkeyContext {
  readonly code: string;
  readonly repeat: boolean;
  readonly isEditableTarget: boolean;
  readonly isAnyModalOpen: boolean;
  readonly isBlockingModalOpen: boolean;
  readonly isSoloDraftOpen: boolean;
  readonly paused: boolean;
}

/**
 * Priority-ordered hotkey classifier for Null Swarm keyboard events.
 * Gates gameplay inputs (WASD/Arrows, Dash, Reboot, non-solo-draft Digit1-3) when `paused`,
 * while preserving `Escape`, `KeyM`, `Space` (co-op unpause / solo pause menu), and solo draft picks.
 */
export function classifyNullSwarmHotkey(
  ctx: NullSwarmHotkeyContext,
): NullSwarmHotkeyAction {
  if (ctx.code === 'Escape') {
    return ctx.isAnyModalOpen ? { kind: 'none' } : { kind: 'open_pause_menu' };
  }
  if (ctx.isEditableTarget) {
    return { kind: 'none' };
  }
  if (!ctx.repeat && ctx.code === 'KeyM') {
    return { kind: 'toggle_mute' };
  }
  if (ctx.isBlockingModalOpen) {
    return { kind: 'none' };
  }
  if (
    !ctx.repeat &&
    (ctx.code === 'Digit1' || ctx.code === 'Digit2' || ctx.code === 'Digit3')
  ) {
    if (ctx.paused && !ctx.isSoloDraftOpen) {
      return { kind: 'none' };
    }
    const choice: 1 | 2 | 3 =
      ctx.code === 'Digit1' ? 1 : ctx.code === 'Digit2' ? 2 : 3;
    return { kind: 'draft_pick', choice };
  }
  if (ctx.isSoloDraftOpen) {
    return { kind: 'none' };
  }
  if (!ctx.repeat && ctx.code === 'Space') {
    return { kind: 'toggle_pause' };
  }
  if (ctx.paused) {
    return { kind: 'none' };
  }
  const moveBit = mapKeyToMoveBit(ctx.code);
  if (moveBit !== 0) {
    return { kind: 'move', moveBit };
  }
  if (ctx.repeat) {
    return { kind: 'none' };
  }
  if (ctx.code === 'ShiftLeft' || ctx.code === 'ShiftRight') {
    return { kind: 'dash' };
  }
  if (ctx.code === 'KeyR') {
    return { kind: 'reboot' };
  }
  return { kind: 'none' };
}
