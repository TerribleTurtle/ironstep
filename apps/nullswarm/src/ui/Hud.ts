import type { NullSwarmRoomState } from '../game/net/roomClient.ts';
import {
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_TICK_HZ,
  WEAPON_METADATA,
} from '../game/sim/config.ts';
import type {
  NullSwarmDraftOfferHud,
  NullSwarmHudTelemetry,
} from '../game/sim/config.ts';
import { MatchScorecardDialog } from './MatchScorecardDialog.ts';
import { TouchControls } from './TouchControls.ts';

export interface NullSwarmHudCallbacks {
  readonly onReboot: () => void;
  readonly onDash: () => void;
  readonly onTouchMoveMask: (moveMask: number) => void;
  readonly onTogglePause: () => void;
  readonly onToggleMute: () => void;
  readonly onToggleShake: () => void;
  readonly onOpenScorecard: () => void;
  readonly onResumeFromScorecard: () => void;
  readonly onRetrySameSeed: () => void;
  readonly onRestartSolo: () => void;
  readonly onExportReplay: () => void;
  readonly onVerifyReplayBytes: (bytes: Uint8Array, filename: string) => void;
  readonly onJoinRoom: (roomId: string, playerCount: number) => void;
  readonly onLeaveRoom: () => void;
  readonly onRewindSafeSpot: (tick: number) => void;
  readonly onPickDraft: (choice: 1 | 2 | 3) => void;
}

function formatClock(ticks: number): string {
  const totalSec = Math.max(0, Math.floor(ticks / SIM_TICK_HZ));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function setBtnLabelWithKbd(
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

function createDraftCardButtons(
  onPickDraft: (choice: 1 | 2 | 3) => void,
): readonly HTMLButtonElement[] {
  const buttons: HTMLButtonElement[] = [];
  const choices: readonly (1 | 2 | 3)[] = [1, 2, 3];
  for (const choice of choices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ns-draft-card';
    btn.addEventListener('click', () => onPickDraft(choice));
    buttons.push(btn);
  }
  return buttons;
}

function renderDraftCards(
  buttons: readonly HTMLButtonElement[],
  offers: readonly NullSwarmDraftOfferHud[],
): void {
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const offer = offers[i];
    if (btn === undefined) continue;
    if (offer === undefined) {
      btn.hidden = true;
      continue;
    }
    btn.hidden = false;
    const badge = offer.isWeapon ? 'WEAPON' : 'MOD';
    const lvlText = offer.overclock
      ? `Lv${offer.currentLevel} -> OC`
      : offer.currentLevel === 0
        ? 'NEW Lv1'
        : `Lv${offer.currentLevel} -> Lv${offer.nextLevel}`;
    btn.replaceChildren();

    const header = document.createElement('span');
    header.className = 'ns-draft-card-head';
    header.textContent = `[${offer.choiceIndex}] ${offer.name} · ${badge} (${lvlText})`;

    const desc = document.createElement('span');
    desc.className = 'ns-draft-card-desc';
    desc.textContent = offer.summary;

    btn.append(header, desc);
  }
}

export class NullSwarmHud {
  public readonly rootEl: HTMLDivElement;
  public readonly stageEl: HTMLDivElement;
  public readonly scorecardDialog: MatchScorecardDialog;
  public readonly touchControls: TouchControls;

  private readonly topbarEl: HTMLElement;
  private readonly portraitNudgeEl: HTMLDivElement;
  private readonly coopDetailsEl: HTMLDetailsElement;
  private readonly roomInputEl: HTMLInputElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly surgeEl: HTMLSpanElement;
  private readonly hpEl: HTMLSpanElement;
  private readonly killsEl: HTMLSpanElement;
  private readonly levelEl: HTMLSpanElement;
  private readonly xpProgressEl: HTMLProgressElement;
  private readonly arsenalEl: HTMLSpanElement;
  private readonly rebootBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly shakeBtn: HTMLButtonElement;
  private readonly statusLiveEl: HTMLSpanElement;
  private readonly roomInfoEl: HTMLSpanElement;
  private readonly safeSpotBtn: HTMLButtonElement;
  private readonly bossBarEl: HTMLDivElement;
  private readonly bossLabelEl: HTMLSpanElement;
  private readonly bossProgressEl: HTMLProgressElement;
  private readonly soloDraftDialogEl: HTMLDialogElement;
  private readonly soloDraftTitleEl: HTMLHeadingElement;
  private readonly soloDraftButtons: readonly HTMLButtonElement[];
  private readonly coopDraftStripEl: HTMLElement;
  private readonly coopDraftHeaderEl: HTMLSpanElement;
  private readonly coopDraftButtons: readonly HTMLButtonElement[];

  private latestSafeSpotTick: number | null = null;
  private lastDraftSignature = '';
  private lastPauseLabel = '';
  private lastRebootLabel = '';

  public constructor(
    mountEl: HTMLElement,
    callbacks: NullSwarmHudCallbacks,
  ) {
    const shell = document.createElement('div');
    shell.className = 'ns-shell';

    const stage = document.createElement('div');
    stage.className = 'ns-stage';
    shell.appendChild(stage);

    const hud = document.createElement('div');
    hud.className = 'ns-hud';

    // Portrait orientation nudge (mobile portrait only; dismissible)
    const portraitNudge = document.createElement('div');
    portraitNudge.className = 'ns-portrait-nudge';
    portraitNudge.setAttribute('data-dismissed', 'false');
    portraitNudge.setAttribute('role', 'status');
    const nudgeText = document.createElement('span');
    nudgeText.textContent = 'Rotate to landscape for full arena view & dual-thumb controls.';
    const nudgeDismiss = document.createElement('button');
    nudgeDismiss.type = 'button';
    nudgeDismiss.className = 'ns-btn';
    nudgeDismiss.textContent = 'Dismiss';
    nudgeDismiss.addEventListener('click', () => {
      portraitNudge.setAttribute('data-dismissed', 'true');
    });
    portraitNudge.append(nudgeText, nudgeDismiss);
    hud.appendChild(portraitNudge);
    this.portraitNudgeEl = portraitNudge;

    // Semantic header topbar
    const topbar = document.createElement('header');
    topbar.className = 'ns-topbar';
    topbar.setAttribute('data-match-state', 'live');

    const title = document.createElement('h1');
    title.className = 'ns-brand';
    title.setAttribute('translate', 'no');
    title.textContent = 'Null Swarm';
    topbar.appendChild(title);

    const stats = document.createElement('div');
    stats.className = 'ns-stats';

    const makeStat = (
      label: string,
      initial: string,
      extraClass = '',
    ): HTMLSpanElement => {
      const wrap = document.createElement('span');
      wrap.className = extraClass ? `ns-stat ${extraClass}` : 'ns-stat';
      const lbl = document.createElement('span');
      lbl.className = 'ns-stat-label';
      lbl.textContent = label;
      const val = document.createElement('span');
      val.className = 'ns-stat-value';
      val.textContent = initial;
      wrap.append(lbl, val);
      stats.appendChild(wrap);
      return val;
    };

    this.clockEl = makeStat('TIME', '00:00');
    this.surgeEl = makeStat('SURGE', '0');
    this.hpEl = makeStat('HP', '100/100');
    this.killsEl = makeStat('KILLS', '0');
    this.levelEl = makeStat('LVL', '1');
    this.arsenalEl = makeStat('MODS', 'PULSE 1', 'ns-stat-arsenal');

    const xpWrap = document.createElement('span');
    xpWrap.className = 'ns-xp-wrap';
    const xpLabel = document.createElement('label');
    xpLabel.className = 'ns-stat-label';
    xpLabel.htmlFor = 'ns-xp-progress';
    xpLabel.textContent = 'XP';
    const xpProgress = document.createElement('progress');
    xpProgress.id = 'ns-xp-progress';
    xpProgress.className = 'ns-xp-bar';
    xpProgress.max = 40;
    xpProgress.value = 0;
    xpWrap.append(xpLabel, xpProgress);
    stats.appendChild(xpWrap);
    this.xpProgressEl = xpProgress;

    topbar.appendChild(stats);

    const actions = document.createElement('div');
    actions.className = 'ns-actions';

    const rebootBtn = document.createElement('button');
    rebootBtn.type = 'button';
    rebootBtn.className = 'ns-btn ns-btn-reboot';
    setBtnLabelWithKbd(rebootBtn, 'Reboot (2)', 'R');
    rebootBtn.addEventListener('click', () => callbacks.onReboot());
    this.rebootBtn = rebootBtn;

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'ns-btn ns-btn-pause';
    setBtnLabelWithKbd(pauseBtn, 'Pause', 'Space');
    pauseBtn.addEventListener('click', () => callbacks.onTogglePause());
    this.pauseBtn = pauseBtn;

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'ns-btn ns-btn-mute';
    muteBtn.setAttribute('aria-pressed', 'false');
    setBtnLabelWithKbd(muteBtn, 'Mute', 'M');
    muteBtn.addEventListener('click', () => callbacks.onToggleMute());
    this.muteBtn = muteBtn;

    const shakeBtn = document.createElement('button');
    shakeBtn.type = 'button';
    shakeBtn.className = 'ns-btn ns-btn-shake';
    shakeBtn.setAttribute('aria-pressed', 'true');
    shakeBtn.textContent = 'Shake';
    shakeBtn.addEventListener('click', () => callbacks.onToggleShake());
    this.shakeBtn = shakeBtn;

    const scorecardBtn = document.createElement('button');
    scorecardBtn.type = 'button';
    scorecardBtn.className = 'ns-btn ns-btn-scorecard';
    scorecardBtn.textContent = 'Scorecard / .nswm';
    scorecardBtn.addEventListener('click', () => callbacks.onOpenScorecard());

    const restartBtn = document.createElement('button');
    restartBtn.type = 'button';
    restartBtn.className = 'ns-btn ns-btn-restart';
    restartBtn.textContent = 'New Run';
    restartBtn.addEventListener('click', () => callbacks.onRestartSolo());

    actions.append(
      rebootBtn,
      pauseBtn,
      muteBtn,
      shakeBtn,
      scorecardBtn,
      restartBtn,
    );
    topbar.appendChild(actions);
    hud.appendChild(topbar);
    this.topbarEl = topbar;

    // Middle area: boss bar, collapsible Co-op Relay panel, non-blocking co-op draft strip
    const mid = document.createElement('div');
    mid.className = 'ns-mid';

    const bossBar = document.createElement('div');
    bossBar.className = 'ns-boss-bar';
    bossBar.hidden = true;
    const bossLabel = document.createElement('span');
    bossLabel.className = 'ns-boss-label';
    bossLabel.textContent = 'KERNEL WARDEN';
    const bossProgress = document.createElement('progress');
    bossProgress.className = 'ns-boss-progress';
    bossProgress.max = 1200;
    bossProgress.value = 1200;
    bossBar.append(bossLabel, bossProgress);
    mid.appendChild(bossBar);
    this.bossBarEl = bossBar;
    this.bossLabelEl = bossLabel;
    this.bossProgressEl = bossProgress;

    const coopDetails = document.createElement('details');
    coopDetails.className = 'ns-coop-panel';
    const summary = document.createElement('summary');
    summary.textContent = 'Co-op Relay (2–4P Lockstep)';
    coopDetails.appendChild(summary);

    const form = document.createElement('form');
    form.className = 'ns-coop-form';

    const roomLabel = document.createElement('label');
    roomLabel.htmlFor = 'ns-room-id';
    roomLabel.textContent = 'Room';

    const roomInput = document.createElement('input');
    roomInput.id = 'ns-room-id';
    roomInput.className = 'ns-input';
    roomInput.type = 'text';
    roomInput.value = 'null-alpha-01';
    roomInput.maxLength = 32;
    roomInput.required = true;
    this.roomInputEl = roomInput;

    const playersLabel = document.createElement('label');
    playersLabel.htmlFor = 'ns-player-count';
    playersLabel.textContent = 'Squad';

    const playerSelect = document.createElement('select');
    playerSelect.id = 'ns-player-count';
    playerSelect.className = 'ns-select';
    for (const count of [2, 3, 4]) {
      const opt = document.createElement('option');
      opt.value = String(count);
      opt.textContent = `${count}P`;
      playerSelect.appendChild(opt);
    }

    const joinBtn = document.createElement('button');
    joinBtn.type = 'submit';
    joinBtn.className = 'ns-btn';
    joinBtn.textContent = 'Join / Create';

    const leaveBtn = document.createElement('button');
    leaveBtn.type = 'button';
    leaveBtn.className = 'ns-btn';
    leaveBtn.textContent = 'Leave';
    leaveBtn.addEventListener('click', () => callbacks.onLeaveRoom());

    const safeSpotBtn = document.createElement('button');
    safeSpotBtn.type = 'button';
    safeSpotBtn.className = 'ns-btn';
    safeSpotBtn.textContent = 'Safe-Spot Rewind';
    safeSpotBtn.hidden = true;
    safeSpotBtn.addEventListener('click', () => {
      if (this.latestSafeSpotTick !== null) {
        callbacks.onRewindSafeSpot(this.latestSafeSpotTick);
      }
    });
    this.safeSpotBtn = safeSpotBtn;

    form.addEventListener('submit', (evt) => {
      evt.preventDefault();
      const id = roomInput.value.trim();
      const count = Number.parseInt(playerSelect.value, 10) || 2;
      if (id.length > 0) {
        callbacks.onJoinRoom(id, count);
      }
    });

    form.append(
      roomLabel,
      roomInput,
      playersLabel,
      playerSelect,
      joinBtn,
      leaveBtn,
      safeSpotBtn,
    );
    coopDetails.appendChild(form);
    mid.appendChild(coopDetails);
    this.coopDetailsEl = coopDetails;

    // Non-blocking 2-4P Co-op Cyber-Mod Draft Strip (0 combat freezes)
    const coopStrip = document.createElement('section');
    coopStrip.className = 'ns-draft-strip';
    coopStrip.setAttribute('aria-label', 'Co-op Cyber-Mod Draft');
    coopStrip.hidden = true;
    const coopHeader = document.createElement('span');
    coopHeader.className = 'ns-draft-header';
    coopHeader.textContent = 'CYBER-MOD DRAFT · Press 1 / 2 / 3';
    const coopRow = document.createElement('div');
    coopRow.className = 'ns-draft-cards';
    const coopButtons = createDraftCardButtons(callbacks.onPickDraft);
    coopRow.append(...coopButtons);
    coopStrip.append(coopHeader, coopRow);
    mid.appendChild(coopStrip);
    this.coopDraftStripEl = coopStrip;
    this.coopDraftHeaderEl = coopHeader;
    this.coopDraftButtons = coopButtons;

    hud.appendChild(mid);

    // Virtual Touch Controls (mobile coarse/no-hover)
    const touchControls = new TouchControls({
      onMoveMaskChange: callbacks.onTouchMoveMask,
      onDash: callbacks.onDash,
      onReboot: callbacks.onReboot,
    });
    hud.appendChild(touchControls.rootEl);
    this.touchControls = touchControls;

    // Semantic footer bottom bar (hidden on coarse short-landscape mobile)
    const bottom = document.createElement('footer');
    bottom.className = 'ns-bottombar';

    const controlsHint = document.createElement('span');
    controlsHint.className = 'ns-controls-hint';
    controlsHint.textContent =
      'WASD / Arrows: Move · Shift: Dash · 1/2/3: Draft Mod · R: Smart System Rollback · M: Mute · Space: Pause';

    const roomInfo = document.createElement('span');
    roomInfo.className = 'ns-room-info';
    roomInfo.textContent = '1P Solo · 30 Hz';
    this.roomInfoEl = roomInfo;

    const statusLive = document.createElement('span');
    statusLive.className = 'ns-status-live';
    statusLive.setAttribute('aria-live', 'polite');
    this.statusLiveEl = statusLive;

    bottom.append(controlsHint, roomInfo, statusLive);
    hud.appendChild(bottom);

    // Native <dialog> for 1P Solo Instant Draft Pause
    const soloDialog = document.createElement('dialog');
    soloDialog.className = 'ns-draft-dialog';
    soloDialog.setAttribute('aria-labelledby', 'ns-solo-draft-title');
    soloDialog.setAttribute('closedby', 'none');
    soloDialog.addEventListener('cancel', (evt) => {
      evt.preventDefault();
    });

    const soloTitle = document.createElement('h2');
    soloTitle.id = 'ns-solo-draft-title';
    soloTitle.className = 'ns-draft-dialog-title';
    soloTitle.textContent = 'LEVEL UP · Choose Cyber-Mod [1 / 2 / 3]';

    const soloCards = document.createElement('div');
    soloCards.className = 'ns-draft-cards ns-draft-cards-modal';
    const soloButtons = createDraftCardButtons(callbacks.onPickDraft);
    if (soloButtons[0] !== undefined) {
      soloButtons[0].autofocus = true;
    }
    soloCards.append(...soloButtons);
    soloDialog.append(soloTitle, soloCards);
    this.soloDraftDialogEl = soloDialog;
    this.soloDraftTitleEl = soloTitle;
    this.soloDraftButtons = soloButtons;

    // Native <dialog> for "One More Run" Cyber Scorecard + .nswm Export/Import
    const scorecardDialog = new MatchScorecardDialog({
      onReboot: callbacks.onReboot,
      onRetrySameSeed: callbacks.onRetrySameSeed,
      onNewSeed: callbacks.onRestartSolo,
      onResume: callbacks.onResumeFromScorecard,
      onExportReplay: callbacks.onExportReplay,
      onVerifyReplayBytes: callbacks.onVerifyReplayBytes,
    });
    this.scorecardDialog = scorecardDialog;

    shell.append(hud, soloDialog, scorecardDialog.rootEl);
    mountEl.replaceChildren(shell);

    this.rootEl = shell;
    this.stageEl = stage;
  }

  public setDefaultRoomId(roomId: string): void {
    this.roomInputEl.value = roomId;
  }

  public setAudioMutePressed(muted: boolean): void {
    this.muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
  }

  public setShakePressed(enabled: boolean): void {
    this.shakeBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  public isAnyModalOpen(): boolean {
    return this.soloDraftDialogEl.open || this.scorecardDialog.isOpen();
  }

  public isSoloDraftOpen(): boolean {
    return this.soloDraftDialogEl.open;
  }

  public closeCoopPanelIfOpen(): boolean {
    if (this.coopDetailsEl.open) {
      this.coopDetailsEl.open = false;
      return true;
    }
    return false;
  }

  public setStatusMessage(message: string): void {
    this.statusLiveEl.textContent = message;
  }

  public getPortraitNudgeElement(): HTMLDivElement {
    return this.portraitNudgeEl;
  }

  public update(
    hud: NullSwarmHudTelemetry | undefined,
    paused: boolean,
    localSlot: number,
    roomState: NullSwarmRoomState | null,
    seed: number,
  ): void {
    const nextPauseLabel = paused ? 'Resume' : 'Pause';
    if (nextPauseLabel !== this.lastPauseLabel) {
      this.lastPauseLabel = nextPauseLabel;
      setBtnLabelWithKbd(this.pauseBtn, nextPauseLabel, 'Space');
    }

    const isCoop = roomState !== null && roomState.phase === 'connected';
    this.topbarEl.setAttribute('data-match-state', paused ? 'paused' : 'live');

    if (hud !== undefined) {
      this.clockEl.textContent = formatClock(hud.waveClockTicks);
      this.surgeEl.textContent = hud.endlessMode
        ? `${hud.surgeWave} (ENDLESS)`
        : String(hud.surgeWave);

      const localRunner =
        hud.runners.find((r) => r.slot === localSlot) ?? hud.runners[0];
      if (localRunner !== undefined) {
        this.hpEl.textContent = `${localRunner.hp}/${localRunner.maxHp}`;
        const owned: string[] = [];
        for (let w = 0; w < WEAPON_METADATA.length; w++) {
          const lvl = localRunner.weaponLevels[w] ?? 0;
          const meta = WEAPON_METADATA[w];
          if (lvl > 0 && meta !== undefined) {
            owned.push(`${meta.shortName} ${lvl}`);
          }
        }
        this.arsenalEl.textContent = owned.length > 0 ? owned.join(' · ') : 'PULSE 1';

        const hasPending =
          localRunner.pendingDrafts > 0 && localRunner.draftOffers.length === 3;
        const soloModalMode =
          hasPending &&
          !isCoop &&
          hud.runners.length === 1 &&
          !this.scorecardDialog.isOpen();
        const coopStripMode = hasPending && !soloModalMode && !this.scorecardDialog.isOpen();

        const sig = hasPending
          ? `${soloModalMode ? 'S' : 'C'}:${localRunner.pendingDrafts}:${localRunner.draftOffers.map((o) => `${o.cardId}-${o.currentLevel}`).join(',')}`
          : '';

        if (soloModalMode) {
          this.coopDraftStripEl.hidden = true;
          if (sig !== this.lastDraftSignature) {
            this.lastDraftSignature = sig;
            this.soloDraftTitleEl.textContent =
              localRunner.pendingDrafts > 1
                ? `LEVEL UP (+${localRunner.pendingDrafts} queued) · Choose Cyber-Mod [1 / 2 / 3]`
                : 'LEVEL UP · Choose Cyber-Mod [1 / 2 / 3]';
            renderDraftCards(this.soloDraftButtons, localRunner.draftOffers);
          }
          if (!this.soloDraftDialogEl.open) {
            this.soloDraftDialogEl.showModal();
          }
        } else {
          if (this.soloDraftDialogEl.open) {
            this.soloDraftDialogEl.close();
          }
          if (coopStripMode) {
            this.coopDraftStripEl.hidden = false;
            if (sig !== this.lastDraftSignature) {
              this.lastDraftSignature = sig;
              this.coopDraftHeaderEl.textContent =
                localRunner.pendingDrafts > 1
                  ? `CO-OP DRAFT (+${localRunner.pendingDrafts} banked) · Press 1 / 2 / 3 while moving`
                  : 'CO-OP DRAFT · Press 1 / 2 / 3 while moving (0 combat freeze)';
              renderDraftCards(this.coopDraftButtons, localRunner.draftOffers);
            }
          } else {
            this.coopDraftStripEl.hidden = true;
            this.lastDraftSignature = '';
          }
        }

        const isVictory = hud.matchStatus === MATCH_STATUS_VICTORY;
        this.touchControls.updateState(
          localRunner.dashCooldownTicks,
          hud.rebootCharges,
          isVictory,
        );
      }

      this.killsEl.textContent = String(hud.totalKills);
      this.levelEl.textContent = String(hud.teamLevel);
      this.xpProgressEl.max = Math.max(1, hud.teamXpNext);
      this.xpProgressEl.value = Math.min(hud.teamXp, this.xpProgressEl.max);

      if (hud.activeBoss !== null) {
        this.bossBarEl.hidden = false;
        const warn =
          hud.activeBoss.telegraphTicks > 0 ? ' · SLAM INCOMING!' : '';
        this.bossLabelEl.textContent = `${hud.activeBoss.name} (T${hud.activeBoss.tier}) ${hud.activeBoss.hp}/${hud.activeBoss.maxHp}${warn}`;
        this.bossProgressEl.max = Math.max(1, hud.activeBoss.maxHp);
        this.bossProgressEl.value = Math.min(
          hud.activeBoss.hp,
          this.bossProgressEl.max,
        );
      } else {
        this.bossBarEl.hidden = true;
      }

      const isVictory = hud.matchStatus === MATCH_STATUS_VICTORY;
      const isDefeat = hud.matchStatus === MATCH_STATUS_DEFEAT;
      if (isVictory) {
        this.topbarEl.setAttribute('data-match-state', 'victory');
      } else if (isDefeat) {
        this.topbarEl.setAttribute('data-match-state', 'defeat');
      }

      const nextRebootLabel = isVictory
        ? 'Continue Endless'
        : `Reboot (${hud.rebootCharges})`;
      if (nextRebootLabel !== this.lastRebootLabel) {
        this.lastRebootLabel = nextRebootLabel;
        setBtnLabelWithKbd(this.rebootBtn, nextRebootLabel, 'R');
      }
      this.rebootBtn.disabled = !isVictory && hud.rebootCharges <= 0;

      // Sync native Cyber Scorecard <dialog> automatically on Victory / Defeat
      this.scorecardDialog.sync({
        hud,
        localSlot,
        seed,
        isCoop,
      });
    }

    if (
      roomState !== null &&
      roomState.phase === 'connected' &&
      roomState.roomId !== null
    ) {
      this.roomInfoEl.textContent = `Room ${roomState.roomId} · P${roomState.slot} (${roomState.connectedPlayerCount}/${roomState.config.playerCount})`;
      const latestSafeSpot =
        roomState.latestSafeSpots[roomState.latestSafeSpots.length - 1];
      if (latestSafeSpot !== undefined) {
        this.latestSafeSpotTick = latestSafeSpot.tick;
        this.safeSpotBtn.hidden = false;
        this.safeSpotBtn.textContent = `Safe-Spot @t${latestSafeSpot.tick}`;
      } else {
        this.latestSafeSpotTick = null;
        this.safeSpotBtn.hidden = true;
      }
    } else if (roomState !== null && roomState.phase === 'connecting') {
      this.roomInfoEl.textContent = 'Connecting to Co-op Relay...';
      this.safeSpotBtn.hidden = true;
    } else {
      this.roomInfoEl.textContent = '1P Solo · 30 Hz';
      this.safeSpotBtn.hidden = true;
    }
  }
}
