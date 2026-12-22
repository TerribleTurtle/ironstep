import { summarizeNullSwarmNetTransport } from '../game/net/roomClient.ts';
import type {
  NullSwarmRoomState,
  PeerLinkState,
} from '../game/net/roomClient.ts';
import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  PASSIVE_COUNT,
  PASSIVE_METADATA,
  SIM_TICK_HZ,
  STAGE_LAYOUT_LABELS,
  WEAPON_COUNT,
  WEAPON_METADATA,
} from '../game/sim/config.ts';
import type {
  NullSwarmCrateRevealHud,
  NullSwarmDraftOfferHud,
  NullSwarmHudTelemetry,
  StageLayoutId,
} from '../game/sim/config.ts';
import {
  bindDialogLightDismissFallback,
  createGearIconSvg,
  createPassiveIconSvg,
  createWeaponIconSvg,
  formatArsenalSummary,
  getDraftEvolutionHint,
} from './hudHelpers.ts';
import { MatchScorecardDialog } from './MatchScorecardDialog.ts';
import {
  PauseSettingsDialog,
  setBtnLabelWithKbd,
} from './PauseSettingsDialog.ts';
import { StageLobbyDialog } from './StageLobbyDialog.ts';
import { TouchControls } from './TouchControls.ts';

export interface NullSwarmHudCallbacks {
  readonly onDeployStage: (stageLayout: StageLayoutId, seed: number) => void;
  readonly onStagePickerCancel: () => void;
  readonly onPauseMenuOpenChange: (open: boolean) => void;
  readonly onCrateDialogClose: () => void;
  readonly onReboot: () => void;
  readonly onDash: () => void;
  readonly onTouchMoveMask: (moveMask: number) => void;
  readonly onTogglePause: () => void;
  readonly onToggleMute: () => void;
  readonly onToggleShake: () => void;
  readonly onToggleMouseSteer: () => void;
  readonly onCycleTheme: () => void;
  readonly onOpenScorecard: () => void;
  readonly onResumeFromScorecard: () => void;
  readonly onRetrySameSeed: () => void;
  readonly onRestartSolo: () => void;
  readonly onExportReplay: () => void;
  readonly onVerifyReplayBytes: (bytes: Uint8Array, filename: string) => void;
  readonly onJoinRoom: (
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
  ) => void;
  readonly onInviteFriends: (
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
    seed: number,
  ) => void;
  readonly onLobbyConfigChange: (input: {
    readonly stageLayout: StageLayoutId;
    readonly playerCount: number;
    readonly seed: number;
  }) => void;
  readonly onLobbyReadyToggle: (ready: boolean) => void;
  readonly onLobbyStart: () => void;
  readonly onLeaveLobby: () => void;
  readonly onReturnToLobby: () => void;
  readonly onLeaveRoom: () => void;
  readonly onToggleP2p?: (enabled: boolean) => void;
  readonly onRewindSafeSpot: (tick: number) => void;
  readonly onExportDiagnostics?: () => void;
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
  weaponLevels: readonly number[],
  passiveLevels: readonly number[],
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

    const row = document.createElement('span');
    row.className = 'ns-draft-card-top';

    const iconWrap = document.createElement('span');
    iconWrap.className = offer.isWeapon
      ? 'ns-draft-card-icon ns-draft-card-icon-weapon'
      : 'ns-draft-card-icon ns-draft-card-icon-passive';
    iconWrap.appendChild(
      offer.isWeapon
        ? createWeaponIconSvg(offer.cardId)
        : createPassiveIconSvg(offer.cardId - WEAPON_COUNT),
    );

    const header = document.createElement('span');
    header.className = 'ns-draft-card-head';
    header.textContent = `[${offer.choiceIndex}] ${offer.name} · ${badge} (${lvlText})`;

    row.append(iconWrap, header);

    const desc = document.createElement('span');
    desc.className = 'ns-draft-card-desc';
    desc.textContent = offer.summary;

    btn.append(row, desc);

    const evoHint = getDraftEvolutionHint(offer, weaponLevels, passiveLevels);
    if (evoHint !== null) {
      const hint = document.createElement('span');
      hint.className = 'ns-draft-card-synergy';
      hint.textContent = evoHint;
      btn.appendChild(hint);
    }
  }
}

interface ArsenalSlotEls {
  readonly slot: HTMLDivElement;
  readonly badge: HTMLSpanElement;
}

export class NullSwarmHud {
  public readonly rootEl: HTMLDivElement;
  public readonly stageEl: HTMLDivElement;
  public readonly scorecardDialog: MatchScorecardDialog;
  public readonly touchControls: TouchControls;

  private readonly callbacks: NullSwarmHudCallbacks;
  private readonly topbarEl: HTMLElement;
  private readonly xpProgressEl: HTMLProgressElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly subMetaEl: HTMLSpanElement;
  private readonly netBadgeEl: HTMLSpanElement;
  private readonly killsEl: HTMLSpanElement;
  private readonly levelEl: HTMLSpanElement;
  private readonly arsenalGridEl: HTMLDivElement;
  private readonly weaponSlots: readonly ArsenalSlotEls[];
  private readonly passiveSlots: readonly ArsenalSlotEls[];
  private readonly rebootBtn: HTMLButtonElement;

  private readonly bossBarEl: HTMLDivElement;
  private readonly bossLabelEl: HTMLSpanElement;
  private readonly bossProgressEl: HTMLProgressElement;
  private readonly crateBannerEl: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;
  private readonly statusLiveEl: HTMLSpanElement;

  private readonly coopDraftStripEl: HTMLElement;
  private readonly coopDraftHeaderEl: HTMLSpanElement;
  private readonly coopDraftButtons: readonly HTMLButtonElement[];

  // Native <dialog> overlays (Modern Web Guidance top-layer modals)
  private readonly stageLobbyDialog: StageLobbyDialog;
  private readonly pauseSettingsDialog: PauseSettingsDialog;

  private readonly crateDialogEl: HTMLDialogElement;
  private readonly crateBadgeEl: HTMLSpanElement;
  private readonly crateIconWrapEl: HTMLDivElement;
  private readonly crateTitleEl: HTMLHeadingElement;
  private readonly crateRecipeEl: HTMLParagraphElement;
  private readonly crateDetailEl: HTMLParagraphElement;
  private readonly crateContinueBtn: HTMLButtonElement;

  private readonly soloDraftDialogEl: HTMLDialogElement;
  private readonly soloDraftTitleEl: HTMLHeadingElement;
  private readonly soloDraftButtons: readonly HTMLButtonElement[];

  private lastDraftSignature = '';
  private suppressedDraftTick = -1;
  private lastRebootCount = -1;
  private lastRebootVictory = false;
  private p2pEnabled = false;
  private toastTimerId: number | null = null;
  private crateBannerTimerId: number | null = null;

  public constructor(
    mountEl: HTMLElement,
    callbacks: NullSwarmHudCallbacks,
  ) {
    this.callbacks = callbacks;

    const shell = document.createElement('div');
    shell.className = 'ns-shell';

    const stage = document.createElement('div');
    stage.className = 'ns-stage';
    shell.appendChild(stage);

    const hud = document.createElement('div');
    hud.className = 'ns-hud';

    // Edge-to-edge top XP bar (flush to top viewport edge)
    const xpEdgeWrap = document.createElement('div');
    xpEdgeWrap.className = 'ns-xp-edge-wrap';
    const xpLabel = document.createElement('label');
    xpLabel.className = 'ns-sr-only';
    xpLabel.htmlFor = 'ns-xp-progress';
    xpLabel.textContent = 'Team XP';
    const xpProgress = document.createElement('progress');
    xpProgress.id = 'ns-xp-progress';
    xpProgress.className = 'ns-xp-edge-bar';
    xpProgress.max = 50;
    xpProgress.value = 0;
    xpEdgeWrap.append(xpLabel, xpProgress);
    hud.appendChild(xpEdgeWrap);
    this.xpProgressEl = xpProgress;

    // Full-bleed Survivor Top HUD (top-left loadout grid · centered clock · top-right kills/level + gear)
    const topbar = document.createElement('header');
    topbar.className = 'ns-topbar';
    topbar.setAttribute('data-match-state', 'live');

    const brandHeading = document.createElement('h1');
    brandHeading.className = 'ns-brand ns-sr-only';
    brandHeading.setAttribute('translate', 'no');
    brandHeading.textContent = 'Null Swarm';
    topbar.appendChild(brandHeading);

    // Top-left: Compact weapon & passive icon tray
    const hudLeft = document.createElement('div');
    hudLeft.className = 'ns-hud-left';
    const arsenalGrid = document.createElement('div');
    arsenalGrid.className = 'ns-arsenal-grid';
    arsenalGrid.setAttribute('aria-label', 'Equipped weapons and passive mods');
    arsenalGrid.setAttribute('data-arsenal', 'PULSE 1');

    const weaponsRow = document.createElement('div');
    weaponsRow.className = 'ns-arsenal-row ns-arsenal-weapons';
    const weaponSlots: ArsenalSlotEls[] = [];
    for (let w = 0; w < WEAPON_COUNT; w++) {
      const meta = WEAPON_METADATA[w];
      const slot = document.createElement('div');
      slot.className = 'ns-arsenal-slot ns-arsenal-slot-weapon';
      slot.setAttribute('data-owned', w === 0 ? 'true' : 'false');
      slot.setAttribute('data-evolved', 'false');
      slot.title = meta !== undefined ? `${meta.name} — ${meta.summary}` : '';
      slot.appendChild(createWeaponIconSvg(w, 'ns-slot-svg'));
      const badge = document.createElement('span');
      badge.className = 'ns-slot-lvl';
      badge.textContent = w === 0 ? '1' : '';
      slot.appendChild(badge);
      weaponsRow.appendChild(slot);
      weaponSlots.push({ slot, badge });
    }

    const passivesRow = document.createElement('div');
    passivesRow.className = 'ns-arsenal-row ns-arsenal-passives';
    const passiveSlots: ArsenalSlotEls[] = [];
    for (let p = 0; p < PASSIVE_COUNT; p++) {
      const meta = PASSIVE_METADATA[p];
      const slot = document.createElement('div');
      slot.className = 'ns-arsenal-slot ns-arsenal-slot-passive';
      slot.setAttribute('data-owned', 'false');
      slot.title = meta !== undefined ? `${meta.name} — ${meta.summary}` : '';
      slot.appendChild(createPassiveIconSvg(p, 'ns-slot-svg'));
      const badge = document.createElement('span');
      badge.className = 'ns-slot-lvl';
      badge.textContent = '';
      slot.appendChild(badge);
      passivesRow.appendChild(slot);
      passiveSlots.push({ slot, badge });
    }

    arsenalGrid.append(weaponsRow, passivesRow);
    hudLeft.appendChild(arsenalGrid);
    this.arsenalGridEl = arsenalGrid;
    this.weaponSlots = weaponSlots;
    this.passiveSlots = passiveSlots;

    // Top-center: Bold run clock & subtle stage/surge line
    const hudCenter = document.createElement('div');
    hudCenter.className = 'ns-hud-center';
    const clockEl = document.createElement('span');
    clockEl.className = 'ns-clock';
    clockEl.textContent = '00:00';
    const subMetaEl = document.createElement('span');
    subMetaEl.className = 'ns-sub-meta';
    subMetaEl.textContent = 'SURGE 0 · CORRIDOR';
    hudCenter.append(clockEl, subMetaEl);
    this.clockEl = clockEl;
    this.subMetaEl = subMetaEl;

    // Top-right: Network badge (Co-op), Kills, Level, compact Reboot chip, and single Pause/Gear button
    const hudRight = document.createElement('div');
    hudRight.className = 'ns-hud-right';

    const netBadge = document.createElement('span');
    netBadge.className = 'ns-stat-chip ns-net-badge';
    netBadge.setAttribute('data-transport', 'relay');
    netBadge.textContent = 'RELAY';
    netBadge.hidden = true;
    this.netBadgeEl = netBadge;

    const killsChip = document.createElement('span');
    killsChip.className = 'ns-stat-chip ns-stat-kills';
    killsChip.title = 'Enemies Defeated';
    const killsLbl = document.createElement('span');
    killsLbl.className = 'ns-stat-label';
    killsLbl.textContent = 'KILLS';
    const killsVal = document.createElement('span');
    killsVal.className = 'ns-stat-value';
    killsVal.textContent = '0';
    killsChip.append(killsLbl, killsVal);
    this.killsEl = killsVal;

    const levelChip = document.createElement('span');
    levelChip.className = 'ns-stat-chip ns-stat-level';
    levelChip.title = 'Team Level';
    const levelLbl = document.createElement('span');
    levelLbl.className = 'ns-stat-label';
    levelLbl.textContent = 'LV';
    const levelVal = document.createElement('span');
    levelVal.className = 'ns-stat-value';
    levelVal.textContent = '1';
    levelChip.append(levelLbl, levelVal);
    this.levelEl = levelVal;

    const rebootBtn = document.createElement('button');
    rebootBtn.type = 'button';
    rebootBtn.className = 'ns-btn ns-btn-reboot ns-hud-chip-btn';
    rebootBtn.setAttribute('data-reboot-charges', '2');
    rebootBtn.title = 'System Reboot — Rewind -4s + EMP [R]';
    setBtnLabelWithKbd(rebootBtn, '↺ 2', 'R');
    rebootBtn.addEventListener('click', () => callbacks.onReboot());
    this.rebootBtn = rebootBtn;

    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'ns-btn ns-btn-menu ns-hud-chip-btn';
    menuBtn.setAttribute('aria-label', 'Pause and Settings Menu');
    menuBtn.title = 'Pause / Settings [Esc]';
    menuBtn.appendChild(createGearIconSvg());
    const menuKbd = document.createElement('kbd');
    menuKbd.className = 'ns-kbd';
    menuKbd.textContent = 'Esc';
    menuBtn.appendChild(menuKbd);
    menuBtn.addEventListener('click', () => this.openPauseMenu(false));

    hudRight.append(netBadge, killsChip, levelChip, rebootBtn, menuBtn);

    topbar.append(hudLeft, hudCenter, hudRight);
    hud.appendChild(topbar);
    this.topbarEl = topbar;

    // Middle area: boss bar, non-blocking co-op crate banner, subtle toast, co-op draft strip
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

    const crateBanner = document.createElement('div');
    crateBanner.className = 'ns-crate-banner';
    crateBanner.setAttribute('role', 'status');
    crateBanner.hidden = true;
    mid.appendChild(crateBanner);
    this.crateBannerEl = crateBanner;

    const toast = document.createElement('div');
    toast.className = 'ns-toast';
    toast.hidden = true;
    mid.appendChild(toast);
    this.toastEl = toast;

    // Screen-reader / telemetry polite status region (zero bottom bar!)
    const statusLive = document.createElement('span');
    statusLive.className = 'ns-status-live ns-sr-only';
    statusLive.setAttribute('aria-live', 'polite');
    hud.appendChild(statusLive);
    this.statusLiveEl = statusLive;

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

    // Virtual Touch Controls (mobile coarse/no-hover only)
    const touchControls = new TouchControls({
      onMoveMaskChange: callbacks.onTouchMoveMask,
      onDash: callbacks.onDash,
      onReboot: callbacks.onReboot,
    });
    hud.appendChild(touchControls.rootEl);
    this.touchControls = touchControls;

    // =========================================================================
    // 1. Native <dialog> — Pause / Gear Menu (houses Co-op, Audio, Shake, Theme, Mouse, Scorecard)
    // =========================================================================
    const pauseSettingsDialog = new PauseSettingsDialog({
      onPauseMenuOpenChange: callbacks.onPauseMenuOpenChange,
      onTogglePause: callbacks.onTogglePause,
      onToggleMute: callbacks.onToggleMute,
      onToggleShake: callbacks.onToggleShake,
      onToggleMouseSteer: callbacks.onToggleMouseSteer,
      onCycleTheme: callbacks.onCycleTheme,
      onReboot: callbacks.onReboot,
      onOpenScorecard: callbacks.onOpenScorecard,
      onOpenStagePicker: () => {
        this.openStagePicker(
          this.stageLobbyDialog.getSelectedStageLayout(),
          this.stageLobbyDialog.getLastSeed(),
          false,
        );
      },
      onRestartSolo: callbacks.onRestartSolo,
      onJoinRoom: (roomId, playerCount, stageLayout) => {
        this.stageLobbyDialog.setSelectedStageLayout(stageLayout);
        callbacks.onJoinRoom(roomId, playerCount, stageLayout);
      },
      onLeaveRoom: callbacks.onLeaveRoom,
      ...(callbacks.onToggleP2p !== undefined
        ? { onToggleP2p: callbacks.onToggleP2p }
        : {}),
      onRewindSafeSpot: callbacks.onRewindSafeSpot,
      ...(callbacks.onExportDiagnostics !== undefined
        ? { onExportDiagnostics: callbacks.onExportDiagnostics }
        : {}),
      onWillOpen: () => this.touchControls.reset(),
    });
    this.pauseSettingsDialog = pauseSettingsDialog;

    // =========================================================================
    // 2. Native <dialog> — Unified Solo Stage Picker & Co-op Waiting Room
    // =========================================================================
    const stageLobbyDialog = new StageLobbyDialog({
      onDeployStage: callbacks.onDeployStage,
      onStagePickerCancel: callbacks.onStagePickerCancel,
      onOpenCoopRelay: () => this.openPauseMenu(true),
      onInviteFriends: (roomId, playerCount, stageLayout, seed) => {
        this.pauseSettingsDialog.setDefaultRoomId(roomId);
        callbacks.onInviteFriends(roomId, playerCount, stageLayout, seed);
      },
      onLobbyConfigChange: callbacks.onLobbyConfigChange,
      onLobbyReadyToggle: callbacks.onLobbyReadyToggle,
      onLobbyStart: callbacks.onLobbyStart,
      onLeaveLobby: callbacks.onLeaveLobby,
      ...(callbacks.onToggleP2p !== undefined
        ? { onToggleP2p: callbacks.onToggleP2p }
        : {}),
      onStageSelectionChange: (layoutId) => {
        this.pauseSettingsDialog.setSelectedStageLayout(layoutId);
      },
      onWillOpen: () => this.touchControls.reset(),
      onBeforeLobbySync: () => this.pauseSettingsDialog.closeForHandoff(),
    });
    this.stageLobbyDialog = stageLobbyDialog;

    // =========================================================================
    // 3. Native <dialog> — Supply Crate Evolution / Jackpot Reveal
    // =========================================================================
    const crateDialog = document.createElement('dialog');
    crateDialog.className = 'ns-crate-dialog';
    crateDialog.setAttribute('aria-labelledby', 'ns-crate-title');
    crateDialog.setAttribute('closedby', 'any');
    bindDialogLightDismissFallback(crateDialog);

    const crateBadge = document.createElement('span');
    crateBadge.className = 'ns-crate-badge';
    crateBadge.textContent = 'SUPPLY CRATE';

    const crateIconWrap = document.createElement('div');
    crateIconWrap.className = 'ns-crate-emblem';

    const crateTitle = document.createElement('h2');
    crateTitle.id = 'ns-crate-title';
    crateTitle.className = 'ns-crate-title';
    crateTitle.textContent = 'SUPPLY JACKPOT';

    const crateRecipe = document.createElement('p');
    crateRecipe.className = 'ns-crate-recipe';

    const crateDetail = document.createElement('p');
    crateDetail.className = 'ns-crate-detail';

    const crateForm = document.createElement('form');
    crateForm.method = 'dialog';
    crateForm.className = 'ns-crate-actions';
    const crateContinueBtn = document.createElement('button');
    crateContinueBtn.type = 'submit';
    crateContinueBtn.value = 'continue';
    crateContinueBtn.className = 'ns-btn ns-btn-accent ns-crate-btn';
    crateContinueBtn.textContent = 'Claim & Continue';
    crateContinueBtn.autofocus = true;
    crateForm.appendChild(crateContinueBtn);

    crateDialog.append(
      crateBadge,
      crateIconWrap,
      crateTitle,
      crateRecipe,
      crateDetail,
      crateForm,
    );
    crateDialog.addEventListener('close', () => {
      crateDialog.returnValue = '';
      this.callbacks.onCrateDialogClose();
    });
    this.crateDialogEl = crateDialog;
    this.crateBadgeEl = crateBadge;
    this.crateIconWrapEl = crateIconWrap;
    this.crateTitleEl = crateTitle;
    this.crateRecipeEl = crateRecipe;
    this.crateDetailEl = crateDetail;
    this.crateContinueBtn = crateContinueBtn;

    // =========================================================================
    // 4. Native <dialog> — 1P Solo Instant Level-Up Draft Pause
    // =========================================================================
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

    // =========================================================================
    // 5. Native <dialog> — "One More Run" Cyber Scorecard + .nswm Export/Import
    // =========================================================================
    const scorecardDialog = new MatchScorecardDialog({
      onReboot: callbacks.onReboot,
      onRetrySameSeed: callbacks.onRetrySameSeed,
      onNewSeed: callbacks.onRestartSolo,
      onResume: callbacks.onResumeFromScorecard,
      onExportReplay: callbacks.onExportReplay,
      onVerifyReplayBytes: callbacks.onVerifyReplayBytes,
      onReturnToLobby: callbacks.onReturnToLobby,
    });
    this.scorecardDialog = scorecardDialog;

    shell.append(
      hud,
      stageLobbyDialog.rootEl,
      pauseSettingsDialog.rootEl,
      crateDialog,
      soloDialog,
      scorecardDialog.rootEl,
    );
    mountEl.replaceChildren(shell);

    this.rootEl = shell;
    this.stageEl = stage;
  }

  public setSelectedStageLayout(layoutId: StageLayoutId): void {
    this.stageLobbyDialog.setSelectedStageLayout(layoutId);
  }

  public openStagePicker(
    initialStage: StageLayoutId,
    seed: number,
    isInitialBoot: boolean,
  ): void {
    this.stageLobbyDialog.open(initialStage, seed, isInitialBoot);
  }

  public closeStagePicker(): void {
    this.stageLobbyDialog.close();
  }

  public closeStagePickerForLaunch(): void {
    this.stageLobbyDialog.closeForLaunch();
  }

  public closePauseMenuForHandoff(): void {
    this.pauseSettingsDialog.closeForHandoff();
  }

  public isStagePickerOpen(): boolean {
    return this.stageLobbyDialog.isOpen();
  }

  public openPauseMenu(expandCoop = false): void {
    this.pauseSettingsDialog.open(expandCoop);
  }

  public closePauseMenu(): void {
    this.pauseSettingsDialog.close();
  }

  public isPauseMenuOpen(): boolean {
    return this.pauseSettingsDialog.isOpen();
  }

  public openCrateReveal(reveal: NullSwarmCrateRevealHud, isCoop: boolean): void {
    const isEvo = reveal.evolvedWeaponId >= 0 && reveal.evolvedWeaponId < WEAPON_METADATA.length;
    if (isCoop) {
      this.crateBannerEl.hidden = false;
      this.crateBannerEl.setAttribute('data-kind', isEvo ? 'evolution' : 'jackpot');
      this.crateBannerEl.textContent = `${reveal.headline} — ${reveal.detail}`;
      if (this.crateBannerTimerId !== null) {
        window.clearTimeout(this.crateBannerTimerId);
      }
      this.crateBannerTimerId = window.setTimeout(() => {
        this.crateBannerEl.hidden = true;
        this.crateBannerTimerId = null;
      }, 4000);
      return;
    }

    this.crateDialogEl.setAttribute('data-kind', isEvo ? 'evolution' : 'jackpot');
    this.crateBadgeEl.textContent = isEvo
      ? '★ WEAPON EVOLUTION ★'
      : 'SUPPLY CRATE JACKPOT';
    const crateSvg = isEvo
      ? createWeaponIconSvg(reveal.evolvedWeaponId, 'ns-crate-svg')
      : reveal.upgradedCardId >= WEAPON_COUNT
        ? createPassiveIconSvg(reveal.upgradedCardId - WEAPON_COUNT, 'ns-crate-svg')
        : createWeaponIconSvg(
            reveal.upgradedCardId >= 0 ? reveal.upgradedCardId : 0,
            'ns-crate-svg',
          );
    this.crateIconWrapEl.replaceChildren(crateSvg);
    this.crateTitleEl.textContent = reveal.headline;

    if (isEvo) {
      const meta = WEAPON_METADATA[reveal.evolvedWeaponId] ?? WEAPON_METADATA[0];
      const passiveMeta = PASSIVE_METADATA[meta.evolutionPassiveId];
      this.crateRecipeEl.hidden = false;
      this.crateRecipeEl.textContent =
        passiveMeta !== undefined
          ? `${meta.name} Lv6 + ${passiveMeta.name} -> ${meta.evolutionName}`
          : `${meta.name} Lv6 -> ${meta.evolutionName}`;
    } else {
      this.crateRecipeEl.hidden = true;
      this.crateRecipeEl.textContent = '';
    }
    this.crateDetailEl.textContent = reveal.detail;

    if (!this.crateDialogEl.open) {
      this.touchControls.reset();
      this.crateDialogEl.returnValue = '';
      this.crateDialogEl.showModal();
      this.crateContinueBtn.focus();
    }
  }

  public isCrateRevealOpen(): boolean {
    return this.crateDialogEl.open;
  }

  public resetCrateBanner(): void {
    if (this.crateBannerTimerId !== null) {
      window.clearTimeout(this.crateBannerTimerId);
      this.crateBannerTimerId = null;
    }
    this.crateBannerEl.hidden = true;
    if (this.crateDialogEl.open) {
      this.crateDialogEl.returnValue = 'reset';
      this.crateDialogEl.close();
    }
  }

  public setDefaultRoomId(roomId: string): void {
    this.pauseSettingsDialog.setDefaultRoomId(roomId);
  }

  public setAudioMutePressed(muted: boolean): void {
    this.pauseSettingsDialog.setAudioMutePressed(muted);
  }

  public setShakePressed(enabled: boolean): void {
    this.pauseSettingsDialog.setShakePressed(enabled);
  }

  public setMouseSteerPressed(enabled: boolean): void {
    this.pauseSettingsDialog.setMouseSteerPressed(enabled);
  }

  public setThemeName(name: string): void {
    this.pauseSettingsDialog.setThemeName(name);
  }

  public setP2pEnabled(enabled: boolean): void {
    this.p2pEnabled = enabled;
    this.stageLobbyDialog.setP2pEnabled(enabled);
    this.pauseSettingsDialog.setP2pEnabled(enabled);
  }

  public isAnyModalOpen(): boolean {
    return (
      this.stageLobbyDialog.isOpen() ||
      this.pauseSettingsDialog.isOpen() ||
      this.crateDialogEl.open ||
      this.soloDraftDialogEl.open ||
      this.scorecardDialog.isOpen()
    );
  }

  public isSoloDraftOpen(): boolean {
    return this.soloDraftDialogEl.open;
  }

  /** Immediately close the 1P solo draft modal after a pick so the worker can resume cleanly. */
  public closeSoloDraftForPick(currentTick: number): void {
    this.suppressedDraftTick = currentTick;
    this.lastDraftSignature = '';
    if (this.soloDraftDialogEl.open) {
      this.soloDraftDialogEl.close();
    }
  }

  public resetDraftSuppression(): void {
    this.suppressedDraftTick = -1;
    this.lastDraftSignature = '';
    if (this.soloDraftDialogEl.open) {
      this.soloDraftDialogEl.close();
    }
  }

  public closeCoopPanelIfOpen(): boolean {
    return this.pauseSettingsDialog.closeCoopPanelIfOpen();
  }

  public setStatusMessage(message: string): void {
    this.statusLiveEl.textContent = message;
    if (message.trim().length === 0) {
      this.toastEl.hidden = true;
      return;
    }
    this.toastEl.textContent = message;
    this.toastEl.hidden = false;
    if (this.toastTimerId !== null) {
      window.clearTimeout(this.toastTimerId);
    }
    this.toastTimerId = window.setTimeout(() => {
      this.toastEl.hidden = true;
      this.toastTimerId = null;
    }, 3200);
  }

  public dispose(): void {
    if (this.toastTimerId !== null) {
      window.clearTimeout(this.toastTimerId);
      this.toastTimerId = null;
    }
    if (this.crateBannerTimerId !== null) {
      window.clearTimeout(this.crateBannerTimerId);
      this.crateBannerTimerId = null;
    }
    this.stageLobbyDialog.dispose();
    this.pauseSettingsDialog.dispose();
    this.scorecardDialog.dispose();
  }

  public update(
    hud: NullSwarmHudTelemetry | undefined,
    paused: boolean,
    localSlot: number,
    roomState: NullSwarmRoomState | null,
    seed: number,
    isMatchEndConfirmed = true,
    peerLinks: readonly PeerLinkState[] = [],
  ): void {
    this.stageLobbyDialog.setLastSeed(seed);
    const isCoop = roomState !== null && roomState.phase === 'connected';
    const isHost = isCoop && roomState !== null && roomState.role === 'host';
    this.stageLobbyDialog.syncCoopLobby(roomState, this.p2pEnabled, peerLinks);
    this.topbarEl.setAttribute('data-match-state', paused ? 'paused' : 'live');
    this.netBadgeEl.hidden = !isCoop;
    if (isCoop) {
      const transport = summarizeNullSwarmNetTransport(
        roomState,
        peerLinks,
        this.p2pEnabled,
      );
      this.netBadgeEl.setAttribute('data-transport', transport.mode);
      this.netBadgeEl.textContent = transport.label;
      this.netBadgeEl.title = transport.title;
    }

    if (hud !== undefined) {
      this.clockEl.textContent = formatClock(hud.waveClockTicks);

      const stageShort = STAGE_LAYOUT_LABELS[hud.resolvedStageLayout]
        .replace('Horizontal ', '')
        .replace('Vertical ', '')
        .toUpperCase();
      const surgeStr = hud.endlessMode
        ? `ENDLESS · S${hud.surgeWave}`
        : `SURGE ${hud.surgeWave}`;
      const coopTag =
        isCoop && roomState !== null
          ? ` · P${roomState.slot} (${roomState.connectedPlayerCount}/${roomState.config.playerCount})`
          : '';
      this.subMetaEl.textContent = `${surgeStr} · ${stageShort}${coopTag}`;

      const localRunner =
        hud.runners.find((r) => r.slot === localSlot) ?? hud.runners[0];
      if (localRunner !== undefined) {
        // Update top-left Weapon & Passive Icon Grid
        this.arsenalGridEl.setAttribute(
          'data-arsenal',
          formatArsenalSummary(
            localRunner.weaponLevels,
            localRunner.evolvedWeaponMask,
          ),
        );
        for (let w = 0; w < this.weaponSlots.length; w++) {
          const slotEl = this.weaponSlots[w];
          const meta = WEAPON_METADATA[w];
          if (slotEl === undefined || meta === undefined) continue;
          const lvl = localRunner.weaponLevels[w] ?? 0;
          const evolved = (localRunner.evolvedWeaponMask & (1 << w)) !== 0;
          slotEl.slot.setAttribute('data-owned', lvl > 0 ? 'true' : 'false');
          slotEl.slot.setAttribute('data-evolved', evolved ? 'true' : 'false');
          slotEl.badge.textContent = evolved ? '★' : lvl > 0 ? String(lvl) : '';
          slotEl.slot.title = evolved
            ? `★ ${meta.evolutionName} — ${meta.evolutionSummary}`
            : lvl > 0
              ? `${meta.name} Lv${lvl} — ${meta.summary}`
              : `${meta.name} (Locked)`;
        }
        for (let p = 0; p < this.passiveSlots.length; p++) {
          const slotEl = this.passiveSlots[p];
          const meta = PASSIVE_METADATA[p];
          if (slotEl === undefined || meta === undefined) continue;
          const lvl = localRunner.passiveLevels[p] ?? 0;
          slotEl.slot.setAttribute('data-owned', lvl > 0 ? 'true' : 'false');
          slotEl.badge.textContent = lvl > 0 ? String(lvl) : '';
          slotEl.slot.title =
            lvl > 0
              ? `${meta.name} Lv${lvl} — ${meta.summary}`
              : `${meta.name} (Not Equipped)`;
        }

        const isMatchActive = hud.matchStatus === MATCH_STATUS_ACTIVE;
        if (!isMatchActive) {
          if (this.crateDialogEl.open) {
            this.crateDialogEl.returnValue = 'reset';
            this.crateDialogEl.close();
          }
          if (this.soloDraftDialogEl.open) {
            this.soloDraftDialogEl.close();
          }
        }

        const isSoloRun = !isCoop && hud.runners.length === 1;
        const blockingOtherModal =
          !isMatchActive ||
          this.scorecardDialog.isOpen() ||
          this.stageLobbyDialog.isOpen() ||
          this.crateDialogEl.open ||
          this.pauseSettingsDialog.isOpen();
        const hasPending =
          isMatchActive &&
          localRunner.pendingDrafts > 0 &&
          localRunner.draftOffers.length === 3;
        if (hud.tick !== this.suppressedDraftTick) {
          this.suppressedDraftTick = -1;
        }
        const soloModalMode =
          hasPending &&
          isSoloRun &&
          !blockingOtherModal &&
          hud.tick !== this.suppressedDraftTick;
        const coopStripMode =
          hasPending && !isSoloRun && !this.scorecardDialog.isOpen();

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
            renderDraftCards(
              this.soloDraftButtons,
              localRunner.draftOffers,
              localRunner.weaponLevels,
              localRunner.passiveLevels,
            );
          }
          if (!this.soloDraftDialogEl.open) {
            this.touchControls.reset();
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
              renderDraftCards(
                this.coopDraftButtons,
                localRunner.draftOffers,
                localRunner.weaponLevels,
                localRunner.passiveLevels,
              );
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

      if (
        hud.rebootCharges !== this.lastRebootCount ||
        isVictory !== this.lastRebootVictory
      ) {
        this.lastRebootCount = hud.rebootCharges;
        this.lastRebootVictory = isVictory;
        this.rebootBtn.setAttribute('data-reboot-charges', String(hud.rebootCharges));
        setBtnLabelWithKbd(
          this.rebootBtn,
          isVictory ? 'Endless' : `↺ ${hud.rebootCharges}`,
          'R',
        );
      }
      this.rebootBtn.disabled = !isVictory && hud.rebootCharges <= 0;

      // Sync native Cyber Scorecard <dialog> automatically on confirmed Victory / Defeat
      if (isMatchEndConfirmed) {
        const scorecardWasOpen = this.scorecardDialog.isOpen();
        this.scorecardDialog.sync({
          hud,
          localSlot,
          seed,
          isCoop,
          isHost,
        });
        if (!scorecardWasOpen && this.scorecardDialog.isOpen()) {
          this.touchControls.reset();
        }
      }
    }

    this.pauseSettingsDialog.update({
      isCoop,
      paused,
      roomState,
      p2pEnabled: this.p2pEnabled,
      peerLinks,
      ...(hud !== undefined
        ? {
            reboot: {
              charges: hud.rebootCharges,
              isVictory: hud.matchStatus === MATCH_STATUS_VICTORY,
            },
          }
        : {}),
    });
  }
}
