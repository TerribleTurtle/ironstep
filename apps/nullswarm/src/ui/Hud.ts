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

export interface NullSwarmHudCallbacks {
  readonly onReboot: () => void;
  readonly onTogglePause: () => void;
  readonly onRestartSolo: () => void;
  readonly onExportReplay: () => void;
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
  private readonly coopDetailsEl: HTMLDetailsElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly surgeEl: HTMLSpanElement;
  private readonly hpEl: HTMLSpanElement;
  private readonly killsEl: HTMLSpanElement;
  private readonly levelEl: HTMLSpanElement;
  private readonly xpProgressEl: HTMLProgressElement;
  private readonly arsenalEl: HTMLSpanElement;
  private readonly rebootBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly statusLiveEl: HTMLSpanElement;
  private readonly roomInfoEl: HTMLSpanElement;
  private readonly safeSpotBtn: HTMLButtonElement;
  private readonly bossBarEl: HTMLDivElement;
  private readonly bossLabelEl: HTMLSpanElement;
  private readonly bossProgressEl: HTMLProgressElement;
  private readonly bannerEl: HTMLDivElement;
  private readonly bannerTextEl: HTMLSpanElement;
  private readonly bannerActionBtn: HTMLButtonElement;
  private readonly soloDraftDialogEl: HTMLDialogElement;
  private readonly soloDraftTitleEl: HTMLHeadingElement;
  private readonly soloDraftButtons: readonly HTMLButtonElement[];
  private readonly coopDraftStripEl: HTMLElement;
  private readonly coopDraftHeaderEl: HTMLSpanElement;
  private readonly coopDraftButtons: readonly HTMLButtonElement[];

  private latestSafeSpotTick: number | null = null;
  private lastDraftSignature = '';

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

    // Semantic header topbar
    const topbar = document.createElement('header');
    topbar.className = 'ns-topbar';

    const title = document.createElement('h1');
    title.className = 'ns-brand';
    title.textContent = 'Null Swarm';
    topbar.appendChild(title);

    const stats = document.createElement('div');
    stats.className = 'ns-stats';

    const makeStat = (label: string, initial: string): HTMLSpanElement => {
      const wrap = document.createElement('span');
      const lbl = document.createElement('span');
      lbl.className = 'ns-stat-label';
      lbl.textContent = label;
      const val = document.createElement('span');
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
    this.arsenalEl = makeStat('MODS', 'PULSE 1');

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
    rebootBtn.textContent = 'System Reboot [R] (2)';
    rebootBtn.addEventListener('click', () => callbacks.onReboot());
    this.rebootBtn = rebootBtn;

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'ns-btn';
    pauseBtn.textContent = 'Pause [Space]';
    pauseBtn.addEventListener('click', () => callbacks.onTogglePause());
    this.pauseBtn = pauseBtn;

    const restartBtn = document.createElement('button');
    restartBtn.type = 'button';
    restartBtn.className = 'ns-btn';
    restartBtn.textContent = 'New Solo Run';
    restartBtn.addEventListener('click', () => callbacks.onRestartSolo());

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'ns-btn';
    exportBtn.textContent = 'Export .nswm';
    exportBtn.addEventListener('click', () => callbacks.onExportReplay());

    actions.append(rebootBtn, pauseBtn, restartBtn, exportBtn);
    topbar.appendChild(actions);
    hud.appendChild(topbar);

    // Middle area: boss bar, collapsible Co-op Room panel, non-blocking co-op draft strip & end banner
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

    const banner = document.createElement('div');
    banner.className = 'ns-banner';
    banner.hidden = true;
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const bannerText = document.createElement('span');
    this.bannerTextEl = bannerText;

    const bannerAction = document.createElement('button');
    bannerAction.type = 'button';
    bannerAction.className = 'ns-btn ns-btn-reboot';
    bannerAction.addEventListener('click', () => callbacks.onReboot());
    this.bannerActionBtn = bannerAction;

    const bannerRestart = document.createElement('button');
    bannerRestart.type = 'button';
    bannerRestart.className = 'ns-btn';
    bannerRestart.textContent = 'New Solo Run';
    bannerRestart.addEventListener('click', () => callbacks.onRestartSolo());

    banner.append(bannerText, bannerAction, bannerRestart);
    mid.appendChild(banner);
    this.bannerEl = banner;
    hud.appendChild(mid);

    // Semantic footer bottom bar
    const bottom = document.createElement('footer');
    bottom.className = 'ns-bottombar';

    const controlsHint = document.createElement('span');
    controlsHint.textContent =
      'WASD / Arrows: Move · Shift: Dash · 1/2/3: Draft Mod · R: Smart System Rollback · Space: Pause';

    const roomInfo = document.createElement('span');
    roomInfo.textContent = '1P Solo · 30 Hz';
    this.roomInfoEl = roomInfo;

    const statusLive = document.createElement('span');
    statusLive.className = 'ns-status-live';
    statusLive.setAttribute('aria-live', 'polite');
    this.statusLiveEl = statusLive;

    bottom.append(controlsHint, roomInfo, statusLive);
    hud.appendChild(bottom);

    // Native <dialog> for 1P Solo Instant Draft Pause (Modern Web Guidance modal pattern)
    const soloDialog = document.createElement('dialog');
    soloDialog.className = 'ns-draft-dialog';
    soloDialog.setAttribute('aria-labelledby', 'ns-solo-draft-title');
    soloDialog.setAttribute('closedby', 'none');
    soloDialog.addEventListener('cancel', (evt) => {
      evt.preventDefault();
    });

    const soloTitle = document.createElement('h1');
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

    shell.append(hud, soloDialog);
    mountEl.replaceChildren(shell);

    this.rootEl = shell;
    this.stageEl = stage;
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

  public update(
    hud: NullSwarmHudTelemetry | undefined,
    paused: boolean,
    localSlot: number,
    roomState: NullSwarmRoomState | null,
  ): void {
    this.pauseBtn.textContent = paused ? 'Resume [Space]' : 'Pause [Space]';
    const isCoop = roomState !== null && roomState.phase === 'connected';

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

        // Update 1P modal draft dialog vs 2-4P non-blocking HUD draft strip
        const hasPending =
          localRunner.pendingDrafts > 0 && localRunner.draftOffers.length === 3;
        const soloModalMode =
          hasPending && !isCoop && hud.runners.length === 1;
        const coopStripMode = hasPending && !soloModalMode;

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

      this.rebootBtn.textContent = isVictory
        ? 'Continue Endless [R]'
        : `System Reboot [R] (${hud.rebootCharges})`;
      this.rebootBtn.disabled = !isVictory && hud.rebootCharges <= 0;

      if (isDefeat) {
        this.bannerEl.hidden = false;
        this.bannerTextEl.textContent =
          hud.rebootCharges > 0
            ? `SQUAD DOWN · Trigger Smart System Rollback to restore arena while keeping Lvl ${hud.teamLevel} & upgrades!`
            : `RUN ENDED · ${hud.totalKills} kills · Lvl ${hud.teamLevel}`;
        this.bannerActionBtn.hidden = hud.rebootCharges <= 0;
        this.bannerActionBtn.textContent = `System Reboot [R] (${hud.rebootCharges})`;
      } else if (isVictory) {
        this.bannerEl.hidden = false;
        this.bannerTextEl.textContent = `CLIMAX CLEARED · ${hud.totalKills} kills · ${hud.bossDefeatedCount} boss · Lvl ${hud.teamLevel}`;
        this.bannerActionBtn.hidden = false;
        this.bannerActionBtn.textContent = 'Continue Endless [R]';
      } else {
        this.bannerEl.hidden = true;
      }
    }

    if (roomState !== null && roomState.phase === 'connected' && roomState.roomId !== null) {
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
