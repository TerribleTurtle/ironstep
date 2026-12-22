import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import {
  countMaskBits,
  formatDefaultPlayerName,
  hasSlotInMask,
  parseDisconnectSafeSpotSlot,
} from '@terribleturtles/ironstep/protocol';
import type {
  RewindProposalReason,
  RoomSafeSpotRecord,
  ServerRewindProposalPayload,
} from '@terribleturtles/ironstep/protocol';
import type { RoomClientState } from '../game/net/roomClient.ts';
import { getUnitDef } from '../game/sim/config.ts';
import type { SpawnFrontId, WaveBurstDef } from '../game/sim/config.ts';
import { SPAWN_FRONT_LABELS, formatMatchClock } from '../game/sim/hudFormat.ts';

const INT_FORMATTER = new Intl.NumberFormat();

export function formatInt(value: number): string {
  return INT_FORMATTER.format(Math.trunc(value));
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className !== undefined) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function setTextIfChanged(el: HTMLElement, next: string): void {
  if (el.textContent !== next) {
    el.textContent = next;
  }
}

export function setAttrIfChanged(el: Element, name: string, next: string): void {
  if (el.getAttribute(name) !== next) {
    el.setAttribute(name, next);
  }
}

export function setDataIfChanged(el: HTMLElement, key: string, next: string): void {
  if (el.dataset[key] !== next) {
    el.dataset[key] = next;
  }
}

export function setDisabledIfChanged(
  el: HTMLButtonElement | HTMLInputElement | HTMLSelectElement,
  disabled: boolean,
): void {
  if (el.disabled !== disabled) {
    el.disabled = disabled;
  }
}

export function createMetric(
  label: string,
  extraClass?: string,
): { root: HTMLSpanElement; value: HTMLSpanElement } {
  const root = createEl(
    'span',
    extraClass !== undefined ? `pf-metric ${extraClass}` : 'pf-metric',
  );
  const labelEl = createEl('span', 'pf-metric-label', label);
  const value = createEl('span', 'pf-metric-value', '—');
  root.append(labelEl, value);
  return { root, value };
}

export function createButton(
  label: string,
  extraClass?: string,
  title?: string,
): HTMLButtonElement {
  const btn = createEl(
    'button',
    extraClass !== undefined ? `pf-btn ${extraClass}` : 'pf-btn',
    label,
  );
  btn.type = 'button';
  if (title !== undefined) {
    btn.title = title;
  }
  return btn;
}

export function createStatPair(label: string): {
  readonly row: HTMLDivElement;
  readonly value: HTMLElement;
} {
  const row = createEl('div', 'pf-match-stat');
  const dt = createEl('dt', 'pf-match-stat-label', label);
  const dd = createEl('dd', 'pf-match-stat-value', '—');
  row.append(dt, dd);
  return { row, value: dd };
}

export interface HudStatCell {
  readonly label: string;
  readonly value: string;
  readonly tone?: string;
}

export function renderStatCells(
  container: HTMLDListElement,
  stats: readonly HudStatCell[],
): void {
  container.replaceChildren();
  for (let i = 0; i < stats.length; i++) {
    const stat = stats[i];
    if (stat === undefined) continue;
    const cell = createEl('div', 'pf-inspector-stat');
    cell.append(
      createEl('dt', 'pf-inspector-stat-label', stat.label),
      createEl('dd', 'pf-inspector-stat-val', stat.value),
    );
    if (stat.tone !== undefined) {
      cell.dataset['tone'] = stat.tone;
    }
    container.appendChild(cell);
  }
}

export function restoreFocusSafe(
  target: HTMLElement | null,
  container: HTMLElement,
): void {
  if (
    target !== null &&
    target !== document.body &&
    target !== document.documentElement &&
    target.isConnected &&
    !target.hasAttribute('disabled')
  ) {
    target.focus({ preventScroll: true });
    return;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && container.contains(active)) {
    active.blur();
  }
}

export function isPopoverCurrentlyOpen(el: HTMLElement): boolean {
  try {
    return el.matches(':popover-open');
  } catch {
    return el.classList.contains(':popover-open');
  }
}

export function hidePopoverSafe(el: HTMLElement): void {
  if (!isPopoverCurrentlyOpen(el)) return;
  if (typeof el.hidePopover === 'function') {
    try {
      el.hidePopover();
    } catch {
      // Ignore if already closed in top layer
    }
  }
}

/**
 * Install a minimal roving-tabindex fallback on a `role="toolbar"` container
 * ONLY when native `focusgroup` is unavailable.
 */
export function installToolbarFocusFallback(
  toolbar: HTMLElement,
  items: readonly HTMLButtonElement[],
): void {
  if ('focusGroup' in HTMLElement.prototype || items.length === 0) {
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item !== undefined) {
      item.tabIndex = i === 0 ? 0 : -1;
    }
  }
  toolbar.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !items.includes(target)) {
      return;
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item !== undefined) {
        item.tabIndex = item === target ? 0 : -1;
      }
    }
  });
  toolbar.addEventListener('keydown', (event) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLButtonElement)) return;
    const currentIdx = items.indexOf(active);
    if (currentIdx === -1) return;

    const rtl = getComputedStyle(toolbar).direction === 'rtl';
    let nextIdx = -1;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + (rtl ? -1 : 1) + items.length) % items.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx + (rtl ? 1 : -1) + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = items.length - 1;
    }
    if (nextIdx === -1) return;

    event.preventDefault();
    const nextItem = items[nextIdx];
    if (nextItem !== undefined) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item !== undefined) {
          item.tabIndex = i === nextIdx ? 0 : -1;
        }
      }
      nextItem.focus();
    }
  });
}

export function resolveHudPlayerName(
  coop: RoomClientState | undefined,
  slot: number,
): string {
  if (coop !== undefined) {
    for (let i = 0; i < coop.players.length; i++) {
      const p = coop.players[i];
      if (p !== undefined && p.slot === slot) {
        return p.displayName;
      }
    }
  }
  return formatDefaultPlayerName(slot);
}

export function formatRewindReasonLabel(
  reason: RewindProposalReason | undefined,
): string {
  if (reason === 'safe_spot') return 'Safe-Spot checkpoint';
  if (reason === 'desync') return 'desync recovery';
  return 'timeline branch';
}

export function formatSafeSpotNotice(
  coop: RoomClientState,
  spot: { readonly tick: number; readonly reason: string },
): string {
  const slotNum = parseDisconnectSafeSpotSlot(spot.reason);
  if (slotNum !== null) {
    const peerName = resolveHudPlayerName(coop, slotNum);
    return `${peerName} disconnected at ${formatMatchClock(spot.tick)} — team Safe-Spot saved.`;
  }
  return `Team Safe-Spot saved at ${formatMatchClock(spot.tick)}.`;
}

export interface EffectiveTickBounds {
  readonly isRemote: boolean;
  readonly minTick: number;
  readonly maxTick: number;
  readonly effectiveMin: number;
  readonly effectiveMax: number;
}

export function resolveEffectiveTickBounds(
  tel: WorkerTelemetry | null,
): EffectiveTickBounds {
  const isRemote = tel?.clockMode === 'remote';
  const minTick = tel?.minReplayableTick ?? 0;
  const maxTick = tel?.maxRecordedTick ?? 0;
  const effectiveMin = isRemote ? 0 : minTick;
  const effectiveMax = maxTick >= effectiveMin ? maxTick : effectiveMin;
  return { isRemote, minTick, maxTick, effectiveMin, effectiveMax };
}

export function resolveActiveSafeSpot(
  coop: RoomClientState | undefined,
  effectiveMax: number,
): RoomSafeSpotRecord | null {
  if (coop === undefined || coop.phase !== 'connected' || coop.role === 'spectator') {
    return null;
  }
  const safeSpot = coop.latestSafeSpots[0];
  if (safeSpot === undefined || safeSpot.tick > effectiveMax) {
    return null;
  }
  return safeSpot;
}

export interface RewindVoteState {
  readonly isProposer: boolean;
  readonly localVoted: boolean;
  readonly localDeclined: boolean;
  readonly votedCount: number;
  readonly declinedCount: number;
}

export function resolveRewindVoteState(
  coop: RoomClientState,
  proposal: ServerRewindProposalPayload,
): RewindVoteState {
  return {
    isProposer: coop.slot === proposal.proposerSlot,
    localVoted: hasSlotInMask(proposal.votedMask, coop.slot),
    localDeclined: hasSlotInMask(proposal.declinedMask ?? 0, coop.slot),
    votedCount: countMaskBits(proposal.votedMask),
    declinedCount: countMaskBits(proposal.declinedMask ?? 0),
  };
}

export function syncRewindVoteButtons(
  approveBtn: HTMLButtonElement,
  cancelBtn: HTMLButtonElement,
  state: RewindVoteState,
  targetClockSuffix?: string,
): void {
  const suffix = targetClockSuffix !== undefined ? ` (${targetClockSuffix})` : '';
  approveBtn.hidden = state.isProposer;
  if (!state.isProposer) {
    setDisabledIfChanged(approveBtn, state.localVoted);
    setTextIfChanged(
      approveBtn,
      state.localVoted ? `Approved${suffix}` : `Approve Rewind${suffix}`,
    );
  }
  cancelBtn.hidden = false;
  setDisabledIfChanged(cancelBtn, !state.isProposer && state.localDeclined);
  setTextIfChanged(
    cancelBtn,
    state.isProposer ? 'Cancel Rewind' : state.localDeclined ? 'Declined' : 'Decline',
  );
}

export interface ReplayButtonState {
  readonly exportDisabled: boolean;
  readonly importDisabled: boolean;
  readonly exportTitle: string;
  readonly importTitle: string;
  readonly hintText: string;
}

export function computeReplayButtonState(
  tel: WorkerTelemetry | null,
  coop: RoomClientState | undefined,
): ReplayButtonState {
  const minTick = tel?.minReplayableTick ?? 0;
  const isRemote = tel?.clockMode === 'remote';
  const isCoopConnected = coop?.phase === 'connected';
  const canLateCoopExport =
    isRemote && isCoopConnected && coop?.roomId !== null && coop?.roomId !== undefined;

  const exportDisabled = minTick > 0 && !canLateCoopExport;
  const importDisabled = isRemote;

  const exportTitle = exportDisabled
    ? 'Export unavailable: session started mid-match without an active Co-op history connection'
    : minTick > 0 && canLateCoopExport
      ? 'Fetch full tick-0 Co-op command history and download verifiable .swmr replay'
      : 'Download compact SWMR binary replay (0..currentTick)';
  const importTitle = importDisabled
    ? 'Leave Co-op room to import a local .swmr replay'
    : 'Load a local same-version SWMR binary replay for timeline inspection';

  let hintText = '';
  if (exportDisabled && importDisabled) {
    hintText = 'Reconnect to Co-op to export, or return to Solo to import a .swmr replay.';
  } else if (exportDisabled) {
    hintText = 'Export requires tick-0 history or an active Co-op room connection.';
  } else if (importDisabled) {
    hintText =
      minTick > 0
        ? 'Late-joiner export fetches full tick-0 history · Leave Co-op to import.'
        : 'Leave Co-op room to import a local .swmr replay.';
  }

  return { exportDisabled, importDisabled, exportTitle, importTitle, hintText };
}

export function applyReplayButtonState(
  exportBtn: HTMLButtonElement,
  importBtn: HTMLButtonElement,
  hintEl: HTMLSpanElement,
  state: ReplayButtonState,
): void {
  setDisabledIfChanged(exportBtn, state.exportDisabled);
  if (exportBtn.title !== state.exportTitle) {
    exportBtn.title = state.exportTitle;
  }
  setDisabledIfChanged(importBtn, state.importDisabled);
  if (importBtn.title !== state.importTitle) {
    importBtn.title = state.importTitle;
  }
  const shouldHide = state.hintText.length === 0;
  if (hintEl.hidden !== shouldHide) {
    hintEl.hidden = shouldHide;
  }
  if (!shouldHide) {
    setTextIfChanged(hintEl, state.hintText);
  }
}

export function formatSpawnFrontDisplayName(front: SpawnFrontId): string {
  const raw = SPAWN_FRONT_LABELS[front];
  return raw
    .split(' ')
    .map((word) =>
      word.length > 0 && /^[A-Z]/.test(word)
        ? `${word[0]}${word.slice(1).toLowerCase()}`
        : word,
    )
    .join(' ');
}

export function formatBurstGroupsSummary(burst: WaveBurstDef): string {
  const parts: string[] = [];
  for (let i = 0; i < burst.groups.length; i++) {
    const group = burst.groups[i];
    if (group === undefined || group.count <= 0) continue;
    const def = getUnitDef(group.unitKind);
    parts.push(`${group.count} ${group.count === 1 ? def.label : def.pluralLabel}`);
  }
  return parts.length > 0 ? parts.join(' + ') : 'Swarm';
}
