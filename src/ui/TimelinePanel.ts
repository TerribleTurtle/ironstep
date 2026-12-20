import type { WorkerTelemetry } from '../engine/runtime/workerRuntime.ts';
import type { RewindProposalReason } from '../game/net/protocol.ts';
import type { RoomClientState } from '../game/net/roomClient.ts';
import { formatMatchClock } from '../game/sim/hudFormat.ts';
import {
  applyReplayButtonState,
  computeReplayButtonState,
  createButton,
  createEl,
  formatInt,
  resolveEffectiveTickBounds,
  restoreFocusSafe,
  setAttrIfChanged,
  setDataIfChanged,
  setDisabledIfChanged,
  setTextIfChanged,
} from './domUtils.ts';

const MAX_LOCAL_BOOKMARKS = 8 as const;

export interface TimelineUpdateInput {
  readonly seed: number;
  readonly telemetry: WorkerTelemetry | null;
  readonly coopState: RoomClientState | undefined;
}

export interface TimelinePanelCallbacks {
  readonly onSeekTick: (targetTick: number) => void;
  readonly onBranchAtTick: (targetTick: number, reason?: RewindProposalReason) => void;
  readonly onJumpLive: () => void;
  readonly onExportReplay: () => void;
  readonly onImportReplay: () => void;
}

export class TimelinePanel {
  public readonly pillBtn: HTMLButtonElement;
  public readonly panel: HTMLElement;
  private readonly callbacks: TimelinePanelCallbacks;
  private readonly closeBtn: HTMLButtonElement;
  private readonly scrubber: HTMLInputElement;
  private readonly readoutEl: HTMLSpanElement;
  private readonly seekInfoEl: HTMLSpanElement;
  private readonly branchHereBtn: HTMLButtonElement;
  private readonly jumpLiveBtn: HTMLButtonElement;
  private readonly bookmarkBtn: HTMLButtonElement;
  private readonly pinsRow: HTMLDivElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly importBtn: HTMLButtonElement;
  private readonly replayHintEl: HTMLSpanElement;

  private open = false;
  private returnFocusEl: HTMLElement | null = null;
  private isScrubbing = false;
  private pendingRemoteScrubTick: number | null = null;
  private localBookmarks: number[] = [];
  private lastPinsKey = '';
  private prevSeedSynced = -1;
  private prevSliderMin = '';
  private prevSliderMax = '';
  private prevSliderVal = '';
  private lastInput: TimelineUpdateInput | null = null;

  public constructor(callbacks: TimelinePanelCallbacks) {
    this.callbacks = callbacks;

    this.pillBtn = createEl(
      'button',
      'pf-panel pf-timeline-pill',
      'Timeline · 0:00 · Branch #0',
    );
    this.pillBtn.type = 'button';
    this.pillBtn.title = 'Open linear timeline scrubber, bookmarks & .swmr replay controls';
    this.pillBtn.setAttribute('aria-expanded', 'false');
    this.pillBtn.setAttribute('aria-controls', 'pf-timeline-panel');
    this.pillBtn.dataset['rewound'] = 'false';

    this.panel = createEl('section', 'pf-panel pf-tactical-rail pf-timeline-panel');
    this.panel.id = 'pf-timeline-panel';
    this.panel.dataset['open'] = 'false';
    this.panel.setAttribute('aria-label', 'Linear match timeline and replay controls');

    const timelineHeader = createEl('div', 'pf-timeline-header');
    const titleWrap = createEl('div', 'pf-timeline-title');
    const scrubberLabel = createEl('label', undefined, 'Timeline');
    scrubberLabel.htmlFor = 'pf-rewind-scrubber';
    this.readoutEl = createEl(
      'span',
      'pf-metric-value',
      '0:00 / 0:00 · Tick 0 · Branch #0 · Seed 1337',
    );
    this.readoutEl.setAttribute('translate', 'no');
    titleWrap.append(scrubberLabel, this.readoutEl);
    this.closeBtn = createButton('Close', 'pf-btn-sm', 'Close timeline panel (Esc)');
    timelineHeader.append(titleWrap, this.closeBtn);

    const scrubberRow = createEl('div', 'pf-scrubber-row');
    this.scrubber = createEl('input', 'pf-scrubber');
    this.scrubber.id = 'pf-rewind-scrubber';
    this.scrubber.type = 'range';
    this.scrubber.min = '0';
    this.scrubber.max = '0';
    this.scrubber.step = '1';
    this.scrubber.value = '0';
    this.scrubber.setAttribute('aria-valuetext', '0:00 (Tick 0 of 0), Branch 0');

    this.branchHereBtn = createButton(
      'Branch Here',
      'pf-btn-warn',
      'Rewind & fork timeline at scrubbed tick (lands paused so you can react)',
    );
    this.jumpLiveBtn = createButton(
      'Jump Live',
      'pf-btn-accent',
      'Return to latest recorded tick on active branch',
    );
    this.jumpLiveBtn.disabled = true;

    scrubberRow.append(this.scrubber, this.branchHereBtn, this.jumpLiveBtn);

    const pinsBar = createEl('div', 'pf-timeline-pins-row');
    this.bookmarkBtn = createButton(
      '+ Bookmark',
      'pf-btn-sm',
      'Pin the current timeline tick locally for quick rewind lookup',
    );
    this.pinsRow = createEl('div', 'pf-timeline-pins-row');
    this.pinsRow.setAttribute('aria-label', 'Timeline bookmarks and Safe-Spots');
    pinsBar.append(this.bookmarkBtn, this.pinsRow);

    const timelineFooter = createEl('div', 'pf-timeline-footer');
    const timelineReplayBtns = createEl('div', 'pf-btn-group');
    this.exportBtn = createButton(
      'Export .swmr',
      'pf-btn-sm',
      'Download compact SWMR binary replay (0..currentTick)',
    );
    this.importBtn = createButton(
      'Import .swmr',
      'pf-btn-sm',
      'Load a local same-version SWMR binary replay for timeline inspection',
    );
    this.replayHintEl = createEl('span', 'pf-replay-hint', '');
    this.replayHintEl.hidden = true;
    timelineReplayBtns.append(this.exportBtn, this.importBtn, this.replayHintEl);
    this.seekInfoEl = createEl('span', 'pf-hint', 'Snapshots: 1 · Rewinds land paused');
    timelineFooter.append(timelineReplayBtns, this.seekInfoEl);

    this.panel.append(timelineHeader, scrubberRow, pinsBar, timelineFooter);
    this.syncSliderCssVars();
    this.bindEvents();
  }

  public isOpen(): boolean {
    return this.open;
  }

  public setOpen(open: boolean): void {
    if (this.open === open) {
      return;
    }
    if (open) {
      this.returnFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.open = true;
      this.panel.dataset['open'] = 'true';
      this.pillBtn.setAttribute('aria-expanded', 'true');
      if (this.lastInput !== null) {
        this.renderOpenPanel(this.lastInput);
      }
      this.scrubber.focus({ preventScroll: true });
      return;
    }

    this.open = false;
    this.panel.dataset['open'] = 'false';
    this.pillBtn.setAttribute('aria-expanded', 'false');
    const returnTarget = this.returnFocusEl;
    this.returnFocusEl = null;
    restoreFocusSafe(returnTarget, this.panel);
  }

  public toggle(): void {
    this.setOpen(!this.open);
  }

  public clearBookmarks(): void {
    if (this.localBookmarks.length === 0) {
      return;
    }
    this.localBookmarks = [];
    this.lastPinsKey = '';
    if (this.open && this.lastInput !== null) {
      this.updatePins(this.lastInput);
    }
  }

  public update(input: TimelineUpdateInput): void {
    this.lastInput = input;
    const tel = input.telemetry;
    const tick = tel?.tick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const branchId = tel?.branchId ?? 0;
    const isRewound = tick < maxTick;

    const pillSuffix = isRewound ? ' · Rewind' : '';
    setTextIfChanged(
      this.pillBtn,
      `Timeline · ${formatMatchClock(tick)} · Branch #${branchId}${pillSuffix}`,
    );
    setDataIfChanged(this.pillBtn, 'rewound', isRewound ? 'true' : 'false');

    if (input.seed !== this.prevSeedSynced) {
      this.prevSeedSynced = input.seed;
      const maxForReadout = maxTick >= 0 ? maxTick : 0;
      setTextIfChanged(
        this.readoutEl,
        `${formatMatchClock(tick)} / ${formatMatchClock(maxForReadout)} · Tick ${formatInt(tick)} · Branch #${branchId} · Seed ${input.seed}`,
      );
    }

    if (this.open) {
      this.renderOpenPanel(input);
    }
  }

  public dispose(): void {
    this.returnFocusEl = null;
    this.lastInput = null;
  }

  private renderOpenPanel(input: TimelineUpdateInput): void {
    const tel = input.telemetry;
    const tick = tel?.tick ?? 0;
    const branchId = tel?.branchId ?? 0;
    const { isRemote, maxTick, effectiveMin, effectiveMax } =
      resolveEffectiveTickBounds(tel);
    const isRewound = tick < maxTick;

    const minStr = String(effectiveMin);
    const maxStr = String(effectiveMax);
    const prevMin = Number.parseInt(this.scrubber.min || '0', 10) || 0;
    if (effectiveMin <= prevMin) {
      if (this.scrubber.min !== minStr) this.scrubber.min = minStr;
      if (this.scrubber.max !== maxStr) this.scrubber.max = maxStr;
    } else {
      if (this.scrubber.max !== maxStr) this.scrubber.max = maxStr;
      if (this.scrubber.min !== minStr) this.scrubber.min = minStr;
    }

    if (!isRemote && this.pendingRemoteScrubTick !== null) {
      this.pendingRemoteScrubTick = null;
    }
    if (!this.isScrubbing) {
      const displayTarget =
        isRemote && this.pendingRemoteScrubTick !== null
          ? this.pendingRemoteScrubTick
          : tick;
      const clampedVal =
        displayTarget < effectiveMin
          ? effectiveMin
          : displayTarget > effectiveMax
            ? effectiveMax
            : displayTarget;
      const tickStr = String(clampedVal);
      if (this.scrubber.value !== tickStr) {
        this.scrubber.value = tickStr;
      }
    }

    const parsedScrub = Number.parseInt(this.scrubber.value, 10);
    const scrubbedTick = Number.isFinite(parsedScrub) ? parsedScrub : tick;
    setAttrIfChanged(
      this.scrubber,
      'aria-valuetext',
      `${formatMatchClock(scrubbedTick)} (Tick ${formatInt(scrubbedTick)} of ${formatInt(effectiveMax)}), Branch ${branchId}`,
    );
    this.syncSliderCssVars();

    setTextIfChanged(
      this.readoutEl,
      `${formatMatchClock(scrubbedTick)} / ${formatMatchClock(effectiveMax)} · Tick ${formatInt(tick)} · Branch #${branchId} · Seed ${input.seed}`,
    );
    if (tel !== null) {
      const seekSummary =
        tel.lastSeekTicks > 0
          ? ` · Seek ${formatInt(tel.lastSeekTicks)}t (${tel.lastSeekMs.toFixed(1)} ms)`
          : '';
      setTextIfChanged(
        this.seekInfoEl,
        `Snapshots: ${formatInt(tel.snapshotCount)} · Rewinds land paused${seekSummary}`,
      );
    }

    const coop = input.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const branchDisabled =
      effectiveMax === 0 || (isRemote && (!isCoopConnected || coop.role === 'spectator'));
    setDisabledIfChanged(this.branchHereBtn, branchDisabled);
    setDisabledIfChanged(
      this.jumpLiveBtn,
      !isRewound && this.pendingRemoteScrubTick === null,
    );
    setDisabledIfChanged(this.bookmarkBtn, effectiveMax === 0);

    applyReplayButtonState(
      this.exportBtn,
      this.importBtn,
      this.replayHintEl,
      computeReplayButtonState(tel, coop),
    );
    this.updatePins(input);
  }

  private updatePins(input: TimelineUpdateInput): void {
    const { effectiveMin, effectiveMax } = resolveEffectiveTickBounds(input.telemetry);
    const coop = input.coopState;
    const canCoopPin =
      coop !== undefined &&
      coop.phase === 'connected' &&
      coop.role !== 'spectator';

    // Prune bookmarks outside current branch bounds
    if (this.localBookmarks.length > 0) {
      const pruned = this.localBookmarks.filter(
        (t) => t >= effectiveMin && t <= effectiveMax,
      );
      if (pruned.length !== this.localBookmarks.length) {
        this.localBookmarks = pruned;
      }
    }

    const safeSpots = canCoopPin
      ? coop.latestSafeSpots.filter((s) => s.tick <= effectiveMax)
      : [];
    const pinsKey = `${safeSpots.map((s) => `${s.id}:${s.tick}`).join(',')}|${this.localBookmarks.join(',')}`;
    if (pinsKey === this.lastPinsKey) {
      return;
    }
    this.lastPinsKey = pinsKey;
    this.pinsRow.replaceChildren();

    for (let i = 0; i < safeSpots.length; i++) {
      const spot = safeSpots[i];
      if (spot === undefined) continue;
      const chip = createEl('span', 'pf-timeline-pin-chip');
      chip.dataset['kind'] = 'safespot';
      const jumpBtn = createEl(
        'button',
        'pf-timeline-pin-jump',
        `Safe-Spot ${formatMatchClock(spot.tick)}`,
      );
      jumpBtn.type = 'button';
      jumpBtn.title = `Propose co-op rewind to Safe-Spot at ${formatMatchClock(spot.tick)} (${spot.reason})`;
      jumpBtn.addEventListener('click', () => {
        this.callbacks.onBranchAtTick(spot.tick, 'safe_spot');
      });
      chip.appendChild(jumpBtn);
      this.pinsRow.appendChild(chip);
    }

    for (let i = 0; i < this.localBookmarks.length; i++) {
      const bmTick = this.localBookmarks[i];
      if (bmTick === undefined) continue;
      const chip = createEl('span', 'pf-timeline-pin-chip');
      chip.dataset['kind'] = 'bookmark';
      const jumpBtn = createEl(
        'button',
        'pf-timeline-pin-jump',
        `Pin ${formatMatchClock(bmTick)}`,
      );
      jumpBtn.type = 'button';
      jumpBtn.title = `Jump scrubber to bookmarked tick ${formatInt(bmTick)} (${formatMatchClock(bmTick)})`;
      jumpBtn.addEventListener('click', () => {
        this.scrubber.value = String(bmTick);
        this.syncSliderCssVars();
        if (this.lastInput?.telemetry?.clockMode === 'remote') {
          this.pendingRemoteScrubTick = bmTick;
        }
        this.callbacks.onSeekTick(bmTick);
      });
      const delBtn = createEl('button', 'pf-timeline-pin-del', '×');
      delBtn.type = 'button';
      delBtn.setAttribute('aria-label', `Remove bookmark at ${formatMatchClock(bmTick)}`);
      delBtn.addEventListener('click', () => {
        this.localBookmarks = this.localBookmarks.filter((t) => t !== bmTick);
        this.lastPinsKey = '';
        if (this.lastInput !== null) {
          this.updatePins(this.lastInput);
        }
      });
      chip.append(jumpBtn, delBtn);
      this.pinsRow.appendChild(chip);
    }
  }

  private syncSliderCssVars(): void {
    const min = Number.parseInt(this.scrubber.min || '0', 10) || 0;
    const rawMax = Number.parseInt(this.scrubber.max || '0', 10) || 0;
    const max = rawMax > min ? rawMax : min + 1;
    const val = Number.parseInt(this.scrubber.value || '0', 10) || 0;
    const minStr = String(min);
    const maxStr = String(max);
    const valStr = String(val);
    if (minStr !== this.prevSliderMin) {
      this.scrubber.style.setProperty('--attr-min', minStr);
      this.prevSliderMin = minStr;
    }
    if (maxStr !== this.prevSliderMax) {
      this.scrubber.style.setProperty('--attr-max', maxStr);
      this.prevSliderMax = maxStr;
    }
    if (valStr !== this.prevSliderVal) {
      this.scrubber.style.setProperty('--control-value', valStr);
      this.prevSliderVal = valStr;
    }
  }

  private bindEvents(): void {
    this.pillBtn.addEventListener('click', () => this.toggle());
    this.closeBtn.addEventListener('click', () => this.setOpen(false));
    this.bookmarkBtn.addEventListener('click', () => {
      const raw = Number.parseInt(this.scrubber.value, 10);
      const fallbackTick = this.lastInput?.telemetry?.tick ?? 0;
      const pinTick = Number.isFinite(raw) ? raw : fallbackTick;
      if (!this.localBookmarks.includes(pinTick)) {
        this.localBookmarks = [...this.localBookmarks, pinTick]
          .sort((a, b) => a - b)
          .slice(-MAX_LOCAL_BOOKMARKS);
        this.lastPinsKey = '';
        if (this.lastInput !== null) {
          this.updatePins(this.lastInput);
        }
      }
    });

    const releaseScrubberCapture = (pointerId: number): void => {
      this.isScrubbing = false;
      if (
        typeof this.scrubber.hasPointerCapture === 'function' &&
        this.scrubber.hasPointerCapture(pointerId)
      ) {
        this.scrubber.releasePointerCapture(pointerId);
      }
    };
    this.scrubber.addEventListener('pointerdown', (event) => {
      this.isScrubbing = true;
      if (typeof this.scrubber.setPointerCapture === 'function') {
        try {
          this.scrubber.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events without an active pointer cannot be captured
        }
      }
    });
    this.scrubber.addEventListener('pointerup', (event) => {
      releaseScrubberCapture(event.pointerId);
    });
    this.scrubber.addEventListener('pointercancel', (event) => {
      releaseScrubberCapture(event.pointerId);
    });
    this.scrubber.addEventListener('lostpointercapture', () => {
      this.isScrubbing = false;
    });

    const handleScrubSeek = (endDrag: boolean): void => {
      if (endDrag) {
        this.isScrubbing = false;
      }
      this.syncSliderCssVars();
      const target = Number.parseInt(this.scrubber.value, 10);
      if (Number.isFinite(target)) {
        if (this.lastInput?.telemetry?.clockMode === 'remote') {
          this.pendingRemoteScrubTick = target;
        }
        this.callbacks.onSeekTick(target);
      }
    };
    this.scrubber.addEventListener('change', () => handleScrubSeek(true));
    this.scrubber.addEventListener('input', () => handleScrubSeek(false));

    this.branchHereBtn.addEventListener('click', () => {
      const target = Number.parseInt(this.scrubber.value, 10);
      const fallbackTick = this.lastInput?.telemetry?.tick ?? 0;
      const tick = Number.isFinite(target) ? target : fallbackTick;
      this.pendingRemoteScrubTick = null;
      this.callbacks.onBranchAtTick(tick, 'manual');
    });

    this.jumpLiveBtn.addEventListener('click', () => {
      this.isScrubbing = false;
      this.pendingRemoteScrubTick = null;
      const tel = this.lastInput?.telemetry;
      if (tel !== null && tel !== undefined && tel.tick < tel.maxRecordedTick) {
        this.callbacks.onJumpLive();
      }
    });

    this.exportBtn.addEventListener('click', () => this.callbacks.onExportReplay());
    this.importBtn.addEventListener('click', () => this.callbacks.onImportReplay());
  }
}
