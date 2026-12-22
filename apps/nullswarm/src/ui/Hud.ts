import type { NullSwarmRoomState } from '../game/net/roomClient.ts';
import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  PASSIVE_COUNT,
  PASSIVE_METADATA,
  SIM_TICK_HZ,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_LABELS,
  WEAPON_COUNT,
  WEAPON_METADATA,
  isValidStageLayout,
} from '../game/sim/config.ts';
import type {
  NullSwarmCrateRevealHud,
  NullSwarmDraftOfferHud,
  NullSwarmHudTelemetry,
  StageLayoutId,
} from '../game/sim/config.ts';
import {
  STAGE_PICKER_OPTIONS,
  bindDialogLightDismissFallback,
  createGearIconSvg,
  createPassiveIconSvg,
  createStagePreviewSvg,
  createWeaponIconSvg,
  formatArsenalSummary,
  getDraftEvolutionHint,
} from './hudHelpers.ts';
import { MatchScorecardDialog } from './MatchScorecardDialog.ts';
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
  readonly onRewindSafeSpot: (tick: number) => void;
  readonly onPickDraft: (choice: 1 | 2 | 3) => void;
}

const ROOM_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789' as const;

function generateInviteRoomId(): string {
  let suffix = '';
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const bytes = new Uint8Array(4);
    globalThis.crypto.getRandomValues(bytes);
    for (let i = 0; i < 4; i++) {
      const idx = (bytes[i] ?? 0) % ROOM_CODE_ALPHABET.length;
      suffix += ROOM_CODE_ALPHABET.charAt(idx);
    }
  } else {
    const fallback = ((Date.now() >>> 0) ^ 0x5f3759df).toString(36).slice(-4);
    suffix = fallback.padStart(4, 'a');
  }
  return `null-${suffix}`;
}

function buildInviteRoomUrl(roomId: string): string {
  return `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomId)}`;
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
  private readonly stagePickerDialogEl: HTMLDialogElement;
  private readonly stagePickerTitleEl: HTMLHeadingElement;
  private readonly stagePickerSubEl: HTMLParagraphElement;
  private readonly lobbyStripEl: HTMLElement;
  private readonly lobbyRoomTagEl: HTMLSpanElement;
  private readonly lobbyCopyBtn: HTMLButtonElement;
  private readonly lobbyCopyStatusEl: HTMLSpanElement;
  private readonly lobbyPlayerCountSelectEl: HTMLSelectElement;
  private readonly lobbyRosterEl: HTMLDivElement;
  private readonly lobbyCountdownEl: HTMLDivElement;
  private readonly stageRadioButtons: readonly {
    readonly id: StageLayoutId;
    readonly btn: HTMLButtonElement;
  }[];
  private readonly stageSeedInputEl: HTMLInputElement;
  private readonly stageRandSeedBtn: HTMLButtonElement;
  private readonly stageCoopBtn: HTMLButtonElement;
  private readonly stageInviteBtn: HTMLButtonElement;
  private readonly stageDeployBtn: HTMLButtonElement;
  private readonly stageCancelBtn: HTMLButtonElement;
  private readonly lobbyReadyBtn: HTMLButtonElement;
  private readonly lobbyLaunchBtn: HTMLButtonElement;
  private readonly lobbyLeaveBtn: HTMLButtonElement;

  private readonly pauseDialogEl: HTMLDialogElement;
  private readonly pauseResumeBtn: HTMLButtonElement;
  private readonly pauseSquadBtn: HTMLButtonElement;
  private readonly pauseRebootBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly shakeBtn: HTMLButtonElement;
  private readonly mouseSteerBtn: HTMLButtonElement;
  private readonly themeBtn: HTMLButtonElement;
  private readonly coopDetailsEl: HTMLDetailsElement;
  private readonly roomInputEl: HTMLInputElement;
  private readonly coopStageSelectEl: HTMLSelectElement;
  private readonly roomInfoEl: HTMLSpanElement;
  private readonly safeSpotBtn: HTMLButtonElement;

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

  private latestSafeSpotTick: number | null = null;
  private lastDraftSignature = '';
  private suppressedDraftTick = -1;
  private lastPauseLabel = '';
  private lastRebootCount = -1;
  private lastRebootVictory = false;
  private selectedStageLayout: StageLayoutId = STAGE_LAYOUT_CORRIDOR_H;
  private stagePickerBootMode = true;
  private lastSeed = 1337;
  private inCoopLobbyMode = false;
  private isLobbyHost = false;
  private lobbyRoomId = '';
  private lobbyReadyState = false;
  private lobbyCountdownMs = 0;
  private lobbyCountdownSyncedAtMs = 0;
  private lobbyCountdownTimerId: number | null = null;
  private lobbyCopyTimerId: number | null = null;
  private lobbyCopyGeneration = 0;
  private lastRosterSignature = '';
  private lastSyncedLobbySeed = -1;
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

    // Top-right: Kills, Level, compact Reboot chip, and single Pause/Gear button
    const hudRight = document.createElement('div');
    hudRight.className = 'ns-hud-right';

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

    hudRight.append(killsChip, levelChip, rebootBtn, menuBtn);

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
    // 1. Native <dialog> — Unified Solo Stage Picker & Co-op Waiting Room
    // =========================================================================
    const stageDialog = document.createElement('dialog');
    stageDialog.className = 'ns-stage-picker-dialog';
    stageDialog.setAttribute('data-mode', 'solo');
    stageDialog.setAttribute('aria-labelledby', 'ns-stage-picker-title');
    stageDialog.setAttribute('closedby', 'closerequest');
    stageDialog.addEventListener('cancel', (evt) => {
      if (this.inCoopLobbyMode) {
        evt.preventDefault();
      }
    });

    const spHeader = document.createElement('div');
    spHeader.className = 'ns-stage-picker-head';
    const spTitle = document.createElement('h2');
    spTitle.id = 'ns-stage-picker-title';
    spTitle.className = 'ns-stage-picker-title';
    spTitle.setAttribute('translate', 'no');
    spTitle.textContent = 'NULL SWARM · DEPLOYMENT SECTOR';
    const spSub = document.createElement('p');
    spSub.className = 'ns-stage-picker-sub';
    spSub.textContent =
      'Pick a sector, survive 05:00 to face the Kernel Warden, and evolve Lv6 weapons with Supply Crates.';
    spHeader.append(spTitle, spSub);
    this.stagePickerTitleEl = spTitle;
    this.stagePickerSubEl = spSub;

    // Inline Squad Lobby Strip (hidden in Solo, shown in Co-op Waiting Room)
    const lobbyStrip = document.createElement('section');
    lobbyStrip.className = 'ns-lobby-strip';
    lobbyStrip.setAttribute('aria-label', 'Co-op Squad Waiting Room');
    lobbyStrip.hidden = true;

    const lobbyTop = document.createElement('div');
    lobbyTop.className = 'ns-lobby-top';

    const lobbyRoomTag = document.createElement('span');
    lobbyRoomTag.className = 'ns-lobby-room-tag';
    lobbyRoomTag.setAttribute('translate', 'no');
    lobbyRoomTag.textContent = 'ROOM —';

    const lobbyCopyBtn = document.createElement('button');
    lobbyCopyBtn.type = 'button';
    lobbyCopyBtn.className = 'ns-btn ns-lobby-copy-btn';
    lobbyCopyBtn.textContent = 'Copy Invite';
    lobbyCopyBtn.addEventListener('click', () => {
      if (this.lobbyRoomId.length > 0) {
        this.copyInviteUrl(this.lobbyRoomId);
      }
    });

    const lobbyCopyStatus = document.createElement('span');
    lobbyCopyStatus.className = 'ns-lobby-copy-status';
    lobbyCopyStatus.setAttribute('role', 'status');
    lobbyCopyStatus.setAttribute('aria-live', 'polite');
    lobbyCopyStatus.hidden = true;

    const lobbyCountWrap = document.createElement('div');
    lobbyCountWrap.className = 'ns-lobby-count-wrap';
    const lobbyCountLabel = document.createElement('label');
    lobbyCountLabel.htmlFor = 'ns-lobby-player-count';
    lobbyCountLabel.className = 'ns-stat-label';
    lobbyCountLabel.textContent = 'SQUAD';
    const lobbyPlayerCountSelect = document.createElement('select');
    lobbyPlayerCountSelect.id = 'ns-lobby-player-count';
    lobbyPlayerCountSelect.name = 'lobbyPlayerCount';
    lobbyPlayerCountSelect.className = 'ns-select';
    for (const count of [2, 3, 4]) {
      const opt = document.createElement('option');
      opt.value = String(count);
      opt.textContent = `${count}P`;
      lobbyPlayerCountSelect.appendChild(opt);
    }
    lobbyPlayerCountSelect.value = '2';
    lobbyPlayerCountSelect.addEventListener('change', () => {
      if (this.inCoopLobbyMode && this.isLobbyHost) {
        this.emitLobbyConfigChange();
      }
    });
    lobbyCountWrap.append(lobbyCountLabel, lobbyPlayerCountSelect);

    lobbyTop.append(lobbyRoomTag, lobbyCopyBtn, lobbyCopyStatus, lobbyCountWrap);

    const lobbyRoster = document.createElement('div');
    lobbyRoster.className = 'ns-lobby-roster';
    lobbyRoster.setAttribute('aria-label', 'Squad Roster');

    const lobbyCountdown = document.createElement('div');
    lobbyCountdown.className = 'ns-lobby-countdown';
    lobbyCountdown.setAttribute('role', 'status');
    lobbyCountdown.setAttribute('aria-live', 'polite');
    lobbyCountdown.setAttribute('data-active', 'false');
    lobbyCountdown.setAttribute('data-remaining-sec', '0');
    lobbyCountdown.textContent = 'Waiting for squad · Ready up or press Deploy Now';

    lobbyStrip.append(lobbyTop, lobbyRoster, lobbyCountdown);
    this.lobbyStripEl = lobbyStrip;
    this.lobbyRoomTagEl = lobbyRoomTag;
    this.lobbyCopyBtn = lobbyCopyBtn;
    this.lobbyCopyStatusEl = lobbyCopyStatus;
    this.lobbyPlayerCountSelectEl = lobbyPlayerCountSelect;
    this.lobbyRosterEl = lobbyRoster;
    this.lobbyCountdownEl = lobbyCountdown;

    const spGrid = document.createElement('div');
    spGrid.className = 'ns-stage-grid';
    spGrid.setAttribute('role', 'radiogroup');
    spGrid.setAttribute('aria-label', 'Stage layout');

    const stageRadioButtons: { readonly id: StageLayoutId; readonly btn: HTMLButtonElement }[] = [];
    for (const opt of STAGE_PICKER_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ns-stage-card';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('data-stage-id', String(opt.id));
      btn.setAttribute(
        'aria-checked',
        opt.id === this.selectedStageLayout ? 'true' : 'false',
      );
      btn.tabIndex = opt.id === this.selectedStageLayout ? 0 : -1;

      const preview = createStagePreviewSvg(opt.id);
      const copy = document.createElement('span');
      copy.className = 'ns-stage-card-copy';
      const nameEl = document.createElement('span');
      nameEl.className = 'ns-stage-card-name';
      nameEl.textContent = opt.name;
      const tagEl = document.createElement('span');
      tagEl.className = 'ns-stage-card-tag';
      tagEl.textContent = opt.tag;
      const descEl = document.createElement('span');
      descEl.className = 'ns-stage-card-desc';
      descEl.textContent = opt.description;
      copy.append(nameEl, tagEl, descEl);

      btn.append(preview, copy);
      btn.addEventListener('click', () => {
        if (this.inCoopLobbyMode && !this.isLobbyHost) {
          return;
        }
        this.selectStageOption(opt.id);
        if (this.inCoopLobbyMode && this.isLobbyHost) {
          this.emitLobbyConfigChange();
        }
      });
      btn.addEventListener('keydown', (evt) => {
        if (this.inCoopLobbyMode && !this.isLobbyHost) {
          return;
        }
        const idx = STAGE_PICKER_OPTIONS.findIndex((o) => o.id === opt.id);
        if (idx < 0) return;
        let nextIdx = -1;
        if (evt.code === 'ArrowRight' || evt.code === 'ArrowDown') {
          nextIdx = (idx + 1) % STAGE_PICKER_OPTIONS.length;
        } else if (evt.code === 'ArrowLeft' || evt.code === 'ArrowUp') {
          nextIdx =
            (idx - 1 + STAGE_PICKER_OPTIONS.length) % STAGE_PICKER_OPTIONS.length;
        }
        if (nextIdx >= 0) {
          evt.preventDefault();
          const nextOpt = STAGE_PICKER_OPTIONS[nextIdx];
          if (nextOpt !== undefined) {
            this.selectStageOption(nextOpt.id);
            this.stageRadioButtons[nextIdx]?.btn.focus();
            if (this.inCoopLobbyMode && this.isLobbyHost) {
              this.emitLobbyConfigChange();
            }
          }
        }
      });
      btn.addEventListener('dblclick', () => {
        if (this.inCoopLobbyMode) {
          return;
        }
        this.selectStageOption(opt.id);
        this.commitStageDeploy();
      });
      spGrid.appendChild(btn);
      stageRadioButtons.push({ id: opt.id, btn });
    }
    this.stageRadioButtons = stageRadioButtons;

    const spFooter = document.createElement('div');
    spFooter.className = 'ns-stage-picker-footer';

    const seedRow = document.createElement('div');
    seedRow.className = 'ns-seed-row';
    const seedLabel = document.createElement('label');
    seedLabel.htmlFor = 'ns-stage-seed';
    seedLabel.className = 'ns-stat-label';
    seedLabel.textContent = 'SEED';
    const seedInput = document.createElement('input');
    seedInput.id = 'ns-stage-seed';
    seedInput.className = 'ns-input ns-seed-input';
    seedInput.type = 'text';
    seedInput.inputMode = 'numeric';
    seedInput.maxLength = 10;
    seedInput.value = '1337';
    const commitSeedIfLobbyHost = (): void => {
      if (!this.inCoopLobbyMode || !this.isLobbyHost) {
        return;
      }
      const nextSeed = this.readStageSeed();
      if (nextSeed !== this.lastSyncedLobbySeed) {
        this.emitLobbyConfigChange();
      }
    };
    seedInput.addEventListener('change', commitSeedIfLobbyHost);
    seedInput.addEventListener('blur', commitSeedIfLobbyHost);

    const randSeedBtn = document.createElement('button');
    randSeedBtn.type = 'button';
    randSeedBtn.className = 'ns-btn';
    randSeedBtn.textContent = 'Roll Seed';
    randSeedBtn.addEventListener('click', () => {
      if (this.inCoopLobbyMode && !this.isLobbyHost) {
        return;
      }
      const next = ((Date.now() >>> 0) ^ Math.imul(this.lastSeed | 1, 2654435761)) >>> 0 || 1;
      this.lastSeed = next;
      seedInput.value = String(next);
      if (this.inCoopLobbyMode && this.isLobbyHost) {
        this.emitLobbyConfigChange();
      }
    });
    seedRow.append(seedLabel, seedInput, randSeedBtn);
    this.stageSeedInputEl = seedInput;
    this.stageRandSeedBtn = randSeedBtn;

    const spActions = document.createElement('div');
    spActions.className = 'ns-stage-picker-actions';

    const spCoopBtn = document.createElement('button');
    spCoopBtn.type = 'button';
    spCoopBtn.className = 'ns-btn';
    spCoopBtn.textContent = 'Co-op Relay';
    spCoopBtn.addEventListener('click', () => {
      if (this.stagePickerDialogEl.open) {
        this.stagePickerDialogEl.returnValue = 'coop';
        this.stagePickerDialogEl.close();
      }
      this.openPauseMenu(true);
    });
    this.stageCoopBtn = spCoopBtn;

    const spInviteBtn = document.createElement('button');
    spInviteBtn.type = 'button';
    spInviteBtn.className = 'ns-btn ns-btn-invite';
    spInviteBtn.textContent = 'Invite Friends';
    spInviteBtn.addEventListener('click', () => {
      const roomId = generateInviteRoomId();
      const playerCount = this.readLobbyPlayerCount();
      const seed = this.readStageSeed();
      this.roomInputEl.value = roomId;
      this.lobbyRoomId = roomId;
      this.copyInviteUrl(roomId);
      callbacks.onInviteFriends(roomId, playerCount, this.selectedStageLayout, seed);
    });
    this.stageInviteBtn = spInviteBtn;

    const spCancelBtn = document.createElement('button');
    spCancelBtn.type = 'button';
    spCancelBtn.className = 'ns-btn';
    spCancelBtn.textContent = 'Back';
    spCancelBtn.hidden = true;
    spCancelBtn.addEventListener('click', () => {
      if (this.stagePickerDialogEl.open) {
        this.stagePickerDialogEl.returnValue = 'cancel';
        this.stagePickerDialogEl.close();
      }
    });
    this.stageCancelBtn = spCancelBtn;

    const spDeployBtn = document.createElement('button');
    spDeployBtn.type = 'button';
    spDeployBtn.className = 'ns-btn ns-btn-accent ns-btn-deploy';
    spDeployBtn.textContent = 'Deploy Run';
    spDeployBtn.autofocus = true;
    spDeployBtn.addEventListener('click', () => this.commitStageDeploy());
    this.stageDeployBtn = spDeployBtn;

    const lobbyLeaveBtn = document.createElement('button');
    lobbyLeaveBtn.type = 'button';
    lobbyLeaveBtn.className = 'ns-btn ns-lobby-leave-btn';
    lobbyLeaveBtn.textContent = 'Leave Squad';
    lobbyLeaveBtn.hidden = true;
    lobbyLeaveBtn.addEventListener('click', () => {
      callbacks.onLeaveLobby();
    });
    this.lobbyLeaveBtn = lobbyLeaveBtn;

    const lobbyReadyBtn = document.createElement('button');
    lobbyReadyBtn.type = 'button';
    lobbyReadyBtn.className = 'ns-btn ns-lobby-ready-btn';
    lobbyReadyBtn.setAttribute('aria-pressed', 'false');
    lobbyReadyBtn.textContent = 'Ready';
    lobbyReadyBtn.hidden = true;
    lobbyReadyBtn.addEventListener('click', () => {
      callbacks.onLobbyReadyToggle(!this.lobbyReadyState);
    });
    this.lobbyReadyBtn = lobbyReadyBtn;

    const lobbyLaunchBtn = document.createElement('button');
    lobbyLaunchBtn.type = 'button';
    lobbyLaunchBtn.className = 'ns-btn ns-btn-accent ns-lobby-launch-btn';
    lobbyLaunchBtn.textContent = 'Deploy Now';
    lobbyLaunchBtn.hidden = true;
    lobbyLaunchBtn.addEventListener('click', () => {
      callbacks.onLobbyStart();
    });
    this.lobbyLaunchBtn = lobbyLaunchBtn;

    spActions.append(
      spCoopBtn,
      spInviteBtn,
      spCancelBtn,
      spDeployBtn,
      lobbyLeaveBtn,
      lobbyReadyBtn,
      lobbyLaunchBtn,
    );
    spFooter.append(seedRow, spActions);

    stageDialog.append(spHeader, lobbyStrip, spGrid, spFooter);
    stageDialog.addEventListener('close', () => {
      this.syncLobbyCountdownTimer();
      const rv = stageDialog.returnValue;
      stageDialog.returnValue = '';
      if (rv === 'deploy' || rv === 'coop' || this.inCoopLobbyMode) {
        return;
      }
      if (this.stagePickerBootMode) {
        this.callbacks.onDeployStage(this.selectedStageLayout, this.readStageSeed());
      } else {
        this.callbacks.onStagePickerCancel();
      }
    });
    this.stagePickerDialogEl = stageDialog;

    // =========================================================================
    // 2. Native <dialog> — Pause / Gear Menu (houses Co-op, Audio, Shake, Theme, Mouse, Scorecard)
    // =========================================================================
    const pauseDialog = document.createElement('dialog');
    pauseDialog.className = 'ns-pause-dialog';
    pauseDialog.setAttribute('aria-labelledby', 'ns-pause-title');
    pauseDialog.setAttribute('closedby', 'any');
    bindDialogLightDismissFallback(pauseDialog);

    const pauseHead = document.createElement('div');
    pauseHead.className = 'ns-pause-head';
    const pauseTitle = document.createElement('h2');
    pauseTitle.id = 'ns-pause-title';
    pauseTitle.className = 'ns-pause-title';
    pauseTitle.textContent = 'PAUSED · SYSTEM MENU';
    const pauseResumeBtn = document.createElement('button');
    pauseResumeBtn.type = 'button';
    pauseResumeBtn.className = 'ns-btn ns-btn-accent';
    pauseResumeBtn.textContent = 'Resume';
    pauseResumeBtn.autofocus = true;
    pauseResumeBtn.addEventListener('click', () => this.closePauseMenu());
    pauseHead.append(pauseTitle, pauseResumeBtn);
    this.pauseResumeBtn = pauseResumeBtn;

    const settingsGrid = document.createElement('div');
    settingsGrid.className = 'ns-pause-grid';

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'ns-btn ns-btn-mute';
    muteBtn.setAttribute('aria-pressed', 'false');
    setBtnLabelWithKbd(muteBtn, 'Mute Audio', 'M');
    muteBtn.addEventListener('click', () => callbacks.onToggleMute());
    this.muteBtn = muteBtn;

    const shakeBtn = document.createElement('button');
    shakeBtn.type = 'button';
    shakeBtn.className = 'ns-btn ns-btn-shake';
    shakeBtn.setAttribute('aria-pressed', 'true');
    shakeBtn.textContent = 'Screen Shake: On';
    shakeBtn.addEventListener('click', () => callbacks.onToggleShake());
    this.shakeBtn = shakeBtn;

    const mouseSteerBtn = document.createElement('button');
    mouseSteerBtn.type = 'button';
    mouseSteerBtn.className = 'ns-btn ns-btn-mouse-steer';
    mouseSteerBtn.setAttribute('aria-pressed', 'true');
    mouseSteerBtn.textContent = 'Hold-Mouse Move: On';
    mouseSteerBtn.addEventListener('click', () => callbacks.onToggleMouseSteer());
    this.mouseSteerBtn = mouseSteerBtn;

    const themeBtn = document.createElement('button');
    themeBtn.type = 'button';
    themeBtn.className = 'ns-btn ns-btn-theme';
    themeBtn.textContent = 'Theme: Deep Space Vault';
    themeBtn.addEventListener('click', () => callbacks.onCycleTheme());
    this.themeBtn = themeBtn;

    settingsGrid.append(muteBtn, shakeBtn, mouseSteerBtn, themeBtn);

    const runActionsRow = document.createElement('div');
    runActionsRow.className = 'ns-pause-actions';

    const pauseSquadBtn = document.createElement('button');
    pauseSquadBtn.type = 'button';
    pauseSquadBtn.className = 'ns-btn ns-btn-pause';
    setBtnLabelWithKbd(pauseSquadBtn, 'Pause Squad', 'Space');
    pauseSquadBtn.hidden = true;
    pauseSquadBtn.addEventListener('click', () => callbacks.onTogglePause());
    this.pauseSquadBtn = pauseSquadBtn;

    const pauseRebootBtn = document.createElement('button');
    pauseRebootBtn.type = 'button';
    pauseRebootBtn.className = 'ns-btn ns-btn-reboot';
    setBtnLabelWithKbd(pauseRebootBtn, 'System Reboot (2)', 'R');
    pauseRebootBtn.addEventListener('click', () => {
      this.closePauseMenu();
      callbacks.onReboot();
    });
    this.pauseRebootBtn = pauseRebootBtn;

    const scorecardBtn = document.createElement('button');
    scorecardBtn.type = 'button';
    scorecardBtn.className = 'ns-btn ns-btn-scorecard';
    scorecardBtn.textContent = 'Scorecard / .nswm';
    scorecardBtn.addEventListener('click', () => {
      if (this.pauseDialogEl.open) {
        this.pauseDialogEl.returnValue = 'handoff';
        this.pauseDialogEl.close();
      }
      callbacks.onOpenScorecard();
    });

    const changeStageBtn = document.createElement('button');
    changeStageBtn.type = 'button';
    changeStageBtn.className = 'ns-btn ns-btn-stage-picker';
    changeStageBtn.textContent = 'Stage Picker';
    changeStageBtn.addEventListener('click', () => {
      if (this.pauseDialogEl.open) {
        this.pauseDialogEl.returnValue = 'handoff';
        this.pauseDialogEl.close();
      }
      this.openStagePicker(this.selectedStageLayout, this.lastSeed, false);
    });

    const restartBtn = document.createElement('button');
    restartBtn.type = 'button';
    restartBtn.className = 'ns-btn ns-btn-restart';
    restartBtn.textContent = 'New Seed';
    restartBtn.addEventListener('click', () => {
      if (this.pauseDialogEl.open) {
        this.pauseDialogEl.returnValue = 'handoff';
        this.pauseDialogEl.close();
      }
      callbacks.onRestartSolo();
    });

    runActionsRow.append(
      pauseSquadBtn,
      pauseRebootBtn,
      scorecardBtn,
      changeStageBtn,
      restartBtn,
    );

    // Collapsible Co-op Relay panel tucked cleanly inside the Pause/Gear menu
    const coopDetails = document.createElement('details');
    coopDetails.className = 'ns-coop-panel';
    const summary = document.createElement('summary');
    summary.textContent = 'Co-op Relay (2–4P Lockstep)';
    coopDetails.appendChild(summary);

    const roomInfo = document.createElement('span');
    roomInfo.className = 'ns-room-info';
    roomInfo.textContent = '1P Solo · 30 Hz';
    this.roomInfoEl = roomInfo;

    const form = document.createElement('form');
    form.className = 'ns-coop-form';

    const roomLabel = document.createElement('label');
    roomLabel.htmlFor = 'ns-room-id';
    roomLabel.textContent = 'Room';

    const roomInput = document.createElement('input');
    roomInput.id = 'ns-room-id';
    roomInput.name = 'roomId';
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
    playerSelect.name = 'playerCount';
    playerSelect.className = 'ns-select';
    for (const count of [2, 3, 4]) {
      const opt = document.createElement('option');
      opt.value = String(count);
      opt.textContent = `${count}P`;
      playerSelect.appendChild(opt);
    }

    const coopStageLabel = document.createElement('label');
    coopStageLabel.htmlFor = 'ns-coop-stage';
    coopStageLabel.textContent = 'Stage';

    const coopStageSelect = document.createElement('select');
    coopStageSelect.id = 'ns-coop-stage';
    coopStageSelect.name = 'stageLayout';
    coopStageSelect.className = 'ns-select';
    for (const opt of STAGE_PICKER_OPTIONS) {
      const optionEl = document.createElement('option');
      optionEl.value = String(opt.id);
      optionEl.textContent = STAGE_LAYOUT_LABELS[opt.id];
      coopStageSelect.appendChild(optionEl);
    }
    coopStageSelect.value = String(this.selectedStageLayout);
    this.coopStageSelectEl = coopStageSelect;

    const joinBtn = document.createElement('button');
    joinBtn.type = 'submit';
    joinBtn.className = 'ns-btn ns-btn-accent';
    joinBtn.textContent = 'Join / Create';

    const leaveBtn = document.createElement('button');
    leaveBtn.type = 'button';
    leaveBtn.className = 'ns-btn';
    leaveBtn.textContent = 'Leave';
    leaveBtn.addEventListener('click', () => {
      if (this.pauseDialogEl.open) {
        this.pauseDialogEl.returnValue = 'handoff';
        this.pauseDialogEl.close();
      }
      callbacks.onLeaveRoom();
    });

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
      const parsedStage = Number.parseInt(coopStageSelect.value, 10);
      const stageLayout: StageLayoutId = isValidStageLayout(parsedStage)
        ? parsedStage
        : this.selectedStageLayout;
      if (id.length > 0) {
        this.selectStageOption(stageLayout);
        if (this.pauseDialogEl.open) {
          this.pauseDialogEl.returnValue = 'handoff';
          this.pauseDialogEl.close();
        }
        callbacks.onJoinRoom(id, count, stageLayout);
      }
    });

    form.append(
      roomLabel,
      roomInput,
      playersLabel,
      playerSelect,
      coopStageLabel,
      coopStageSelect,
      joinBtn,
      leaveBtn,
      safeSpotBtn,
    );
    coopDetails.append(roomInfo, form);
    this.coopDetailsEl = coopDetails;

    const controlsCheat = document.createElement('p');
    controlsCheat.className = 'ns-pause-controls';
    controlsCheat.textContent =
      'Move: WASD / Arrows / Hold Click · Dash: Shift · Draft: 1 / 2 / 3 · Reboot: R · Mute: M · Pause: Esc / Space';

    pauseDialog.append(pauseHead, settingsGrid, runActionsRow, coopDetails, controlsCheat);
    pauseDialog.addEventListener('close', () => {
      const rv = pauseDialog.returnValue;
      pauseDialog.returnValue = '';
      if (rv !== 'handoff') {
        this.callbacks.onPauseMenuOpenChange(false);
      }
    });
    this.pauseDialogEl = pauseDialog;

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
      stageDialog,
      pauseDialog,
      crateDialog,
      soloDialog,
      scorecardDialog.rootEl,
    );
    mountEl.replaceChildren(shell);

    this.rootEl = shell;
    this.stageEl = stage;
  }

  private selectStageOption(layoutId: StageLayoutId): void {
    this.selectedStageLayout = layoutId;
    this.coopStageSelectEl.value = String(layoutId);
    for (const item of this.stageRadioButtons) {
      const checked = item.id === layoutId;
      item.btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      item.btn.tabIndex = checked ? 0 : -1;
    }
  }

  public setSelectedStageLayout(layoutId: StageLayoutId): void {
    this.selectStageOption(layoutId);
  }

  private readStageSeed(): number {
    const raw = this.stageSeedInputEl.value.trim();
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      this.lastSeed = parsed >>> 0;
      return this.lastSeed;
    }
    return this.lastSeed >>> 0 || 1;
  }

  private readLobbyPlayerCount(): number {
    const parsed = Number.parseInt(this.lobbyPlayerCountSelectEl.value, 10);
    if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 4) {
      return parsed;
    }
    return 2;
  }

  private emitLobbyConfigChange(): void {
    if (!this.inCoopLobbyMode || !this.isLobbyHost) {
      return;
    }
    const seed = this.readStageSeed();
    const playerCount = this.readLobbyPlayerCount();
    this.lastSyncedLobbySeed = seed;
    this.callbacks.onLobbyConfigChange({
      stageLayout: this.selectedStageLayout,
      playerCount,
      seed,
    });
  }

  private copyInviteUrl(roomId: string): void {
    const url = buildInviteRoomUrl(roomId);
    this.lobbyCopyBtn.setAttribute('data-last-copied-url', url);
    const gen = ++this.lobbyCopyGeneration;
    if (this.lobbyCopyTimerId !== null) {
      window.clearTimeout(this.lobbyCopyTimerId);
      this.lobbyCopyTimerId = null;
    }
    const finish = (copied: boolean): void => {
      if (gen !== this.lobbyCopyGeneration) {
        return;
      }
      this.lobbyCopyStatusEl.hidden = false;
      this.lobbyCopyStatusEl.dataset['tone'] = copied ? 'ok' : 'fallback';
      this.lobbyCopyStatusEl.textContent = copied
        ? `Copied ?room=${roomId}`
        : `Share ?room=${roomId}`;
      if (copied) {
        this.lobbyCopyTimerId = window.setTimeout(() => {
          this.lobbyCopyTimerId = null;
          this.lobbyCopyStatusEl.hidden = true;
          this.lobbyCopyStatusEl.textContent = '';
        }, 2600);
      }
    };
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard !== undefined &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      void navigator.clipboard
        .writeText(url)
        .then(() => finish(true))
        .catch(() => finish(false));
    } else {
      finish(false);
    }
  }

  private renderLobbyCountdown(): void {
    if (!this.inCoopLobbyMode) {
      return;
    }
    let remainingMs = 0;
    if (this.lobbyCountdownMs > 0 && this.lobbyCountdownSyncedAtMs > 0) {
      const elapsed = Math.max(0, Date.now() - this.lobbyCountdownSyncedAtMs);
      remainingMs = Math.max(0, this.lobbyCountdownMs - elapsed);
    }
    if (remainingMs > 0) {
      const sec = Math.max(1, Math.ceil(remainingMs / 1000));
      this.lobbyCountdownEl.setAttribute('data-active', 'true');
      this.lobbyCountdownEl.setAttribute('data-remaining-sec', String(sec));
      this.lobbyCountdownEl.textContent = `Launching in ${sec}s...`;
    } else if (this.lobbyCountdownMs > 0) {
      this.lobbyCountdownEl.setAttribute('data-active', 'true');
      this.lobbyCountdownEl.setAttribute('data-remaining-sec', '0');
      this.lobbyCountdownEl.textContent = 'Deploying squad...';
    } else {
      this.lobbyCountdownEl.setAttribute('data-active', 'false');
      this.lobbyCountdownEl.setAttribute('data-remaining-sec', '0');
      this.lobbyCountdownEl.textContent = this.isLobbyHost
        ? 'Waiting for squad · Ready up or press Deploy Now'
        : 'Waiting for squad · Click Ready to start countdown';
    }
  }

  private syncLobbyCountdownTimer(): void {
    const shouldTick =
      this.inCoopLobbyMode &&
      this.lobbyCountdownMs > 0 &&
      this.stagePickerDialogEl.open;
    if (shouldTick) {
      if (this.lobbyCountdownTimerId === null) {
        this.lobbyCountdownTimerId = window.setInterval(() => {
          this.renderLobbyCountdown();
        }, 150);
      }
    } else if (this.lobbyCountdownTimerId !== null) {
      window.clearInterval(this.lobbyCountdownTimerId);
      this.lobbyCountdownTimerId = null;
    }
  }

  private exitCoopLobbyUi(): void {
    this.inCoopLobbyMode = false;
    this.isLobbyHost = false;
    this.lobbyRoomId = '';
    this.lobbyReadyState = false;
    this.lobbyCountdownMs = 0;
    this.lobbyCountdownSyncedAtMs = 0;
    this.lastRosterSignature = '';
    this.lastSyncedLobbySeed = -1;
    this.syncLobbyCountdownTimer();

    this.stagePickerDialogEl.setAttribute('data-mode', 'solo');
    this.stagePickerTitleEl.textContent = 'NULL SWARM · DEPLOYMENT SECTOR';
    this.stagePickerSubEl.textContent =
      'Pick a sector, survive 05:00 to face the Kernel Warden, and evolve Lv6 weapons with Supply Crates.';
    this.lobbyStripEl.hidden = true;
    this.lobbyPlayerCountSelectEl.disabled = false;
    this.stageSeedInputEl.disabled = false;
    this.stageRandSeedBtn.disabled = false;
    for (const item of this.stageRadioButtons) {
      item.btn.disabled = false;
    }

    this.stageCoopBtn.hidden = false;
    this.stageInviteBtn.hidden = false;
    this.stageCancelBtn.hidden = this.stagePickerBootMode;
    this.stageDeployBtn.hidden = false;
    this.stageDeployBtn.textContent = this.stagePickerBootMode
      ? 'Deploy Run'
      : 'Launch Sector';

    this.lobbyLeaveBtn.hidden = true;
    this.lobbyReadyBtn.hidden = true;
    this.lobbyLaunchBtn.hidden = true;
  }

  private syncCoopLobbyUi(roomState: NullSwarmRoomState | null): void {
    const inLobby =
      roomState !== null &&
      roomState.phase === 'connected' &&
      roomState.lobby.inLobby;

    if (!inLobby || roomState === null) {
      if (this.inCoopLobbyMode) {
        this.exitCoopLobbyUi();
      }
      return;
    }

    const wasInLobby = this.inCoopLobbyMode;
    const isHost = roomState.role === 'host';
    this.inCoopLobbyMode = true;
    this.isLobbyHost = isHost;
    this.lobbyRoomId = roomState.roomId ?? '';

    if (this.pauseDialogEl.open) {
      this.pauseDialogEl.returnValue = 'handoff';
      this.pauseDialogEl.close();
    }

    this.stagePickerDialogEl.setAttribute('data-mode', 'coop-lobby');
    this.stagePickerTitleEl.textContent = 'NULL SWARM · CO-OP STAGING LOBBY';
    this.stagePickerSubEl.textContent = isHost
      ? 'Configure sector, seed, and squad size. Ready up or press Deploy Now.'
      : 'Host configures sector and seed. Click Ready to start the launch countdown.';
    this.lobbyStripEl.hidden = false;
    this.lobbyRoomTagEl.textContent = `ROOM ${this.lobbyRoomId}`;

    let maxClaimedSlot = 1;
    for (let i = 0; i < roomState.players.length; i++) {
      const p = roomState.players[i];
      if (p !== undefined && p.slot > maxClaimedSlot) {
        maxClaimedSlot = p.slot;
      }
    }
    const targetCountStr = String(roomState.config.playerCount);
    if (
      document.activeElement !== this.lobbyPlayerCountSelectEl &&
      this.lobbyPlayerCountSelectEl.value !== targetCountStr
    ) {
      this.lobbyPlayerCountSelectEl.value = targetCountStr;
    }
    for (let i = 0; i < this.lobbyPlayerCountSelectEl.options.length; i++) {
      const opt = this.lobbyPlayerCountSelectEl.options[i];
      if (opt === undefined) continue;
      const val = Number.parseInt(opt.value, 10);
      opt.disabled = Number.isInteger(val) && val < maxClaimedSlot;
    }
    this.lobbyPlayerCountSelectEl.disabled = !isHost;

    this.selectStageOption(roomState.config.stageLayout);
    for (const item of this.stageRadioButtons) {
      item.btn.disabled = !isHost;
    }

    const authSeed = roomState.seed >>> 0 || 1;
    this.stageSeedInputEl.disabled = !isHost;
    this.stageRandSeedBtn.disabled = !isHost;
    if (
      this.lastSyncedLobbySeed !== authSeed ||
      document.activeElement !== this.stageSeedInputEl
    ) {
      this.stageSeedInputEl.value = String(authSeed);
      this.lastSyncedLobbySeed = authSeed;
    }

    this.stageCoopBtn.hidden = true;
    this.stageInviteBtn.hidden = true;
    this.stageCancelBtn.hidden = true;
    this.stageDeployBtn.hidden = true;

    const isSpectator = roomState.role === 'spectator';
    const localReady =
      !isSpectator &&
      roomState.slot >= 1 &&
      (roomState.lobby.readyMask & (1 << (roomState.slot - 1))) !== 0;
    this.lobbyReadyState = localReady;
    this.lobbyReadyBtn.hidden = isSpectator;
    this.lobbyReadyBtn.setAttribute('aria-pressed', localReady ? 'true' : 'false');
    this.lobbyReadyBtn.textContent = localReady ? 'Cancel Ready' : 'Ready';
    this.lobbyLaunchBtn.hidden = !isHost;
    this.lobbyLeaveBtn.hidden = false;

    const seatCount = Math.max(1, roomState.config.playerCount);
    const rosterSig = `${seatCount}|${roomState.slot}|${roomState.connectedMask}|${roomState.lobby.readyMask}|${roomState.players.map((p) => `${p.slot}:${p.displayName}:${p.role}:${p.connected ? 1 : 0}`).join(',')}`;
    if (rosterSig !== this.lastRosterSignature) {
      this.lastRosterSignature = rosterSig;
      this.lobbyRosterEl.replaceChildren();
      for (let slot = 1; slot <= seatCount; slot++) {
        const connected = (roomState.connectedMask & (1 << (slot - 1))) !== 0;
        const ready =
          connected && (roomState.lobby.readyMask & (1 << (slot - 1))) !== 0;
        const profile = roomState.players.find((p) => p.slot === slot);

        const seat = document.createElement('div');
        seat.className = 'ns-lobby-seat';
        seat.setAttribute('data-slot', String(slot));

        const nameSpan = document.createElement('span');
        nameSpan.className = 'ns-lobby-seat-name';
        const baseName =
          profile !== undefined && profile.displayName.length > 0
            ? profile.displayName
            : connected
              ? `Runner #${slot}`
              : `Seat ${slot}`;
        const tags: string[] = [];
        if (slot === 1) tags.push('Host');
        if (slot === roomState.slot) tags.push('You');
        nameSpan.textContent =
          tags.length > 0 ? `${baseName} (${tags.join(' · ')})` : baseName;

        const statusPill = document.createElement('span');
        statusPill.className = 'ns-lobby-seat-status';
        if (!connected) {
          statusPill.setAttribute('data-state', 'open');
          statusPill.textContent = 'Open Seat';
        } else if (ready) {
          statusPill.setAttribute('data-state', 'ready');
          statusPill.textContent = 'Ready';
        } else {
          statusPill.setAttribute('data-state', 'waiting');
          statusPill.textContent = 'Waiting';
        }

        seat.append(nameSpan, statusPill);
        this.lobbyRosterEl.appendChild(seat);
      }
    }

    this.lobbyCountdownMs = roomState.lobby.countdownMs;
    this.lobbyCountdownSyncedAtMs = roomState.lobby.countdownSyncedAtMs;
    this.renderLobbyCountdown();

    if (!this.stagePickerDialogEl.open) {
      this.touchControls.reset();
      this.stagePickerDialogEl.returnValue = '';
      this.stagePickerDialogEl.showModal();
      (isHost ? this.lobbyLaunchBtn : this.lobbyReadyBtn).focus();
    } else if (!wasInLobby) {
      (isHost ? this.lobbyLaunchBtn : this.lobbyReadyBtn).focus();
    }

    this.syncLobbyCountdownTimer();
  }

  private commitStageDeploy(): void {
    const seed = this.readStageSeed();
    if (this.stagePickerDialogEl.open) {
      this.stagePickerDialogEl.returnValue = 'deploy';
      this.stagePickerDialogEl.close();
    }
    this.callbacks.onDeployStage(this.selectedStageLayout, seed);
  }

  public openStagePicker(
    initialStage: StageLayoutId,
    seed: number,
    isInitialBoot: boolean,
  ): void {
    this.stagePickerBootMode = isInitialBoot;
    if (this.inCoopLobbyMode) {
      this.exitCoopLobbyUi();
    }
    this.lastSeed = seed >>> 0 || 1;
    this.stageSeedInputEl.value = String(this.lastSeed);
    this.selectStageOption(initialStage);
    this.stageCancelBtn.hidden = isInitialBoot;
    this.stageDeployBtn.textContent = isInitialBoot ? 'Deploy Run' : 'Launch Sector';
    if (!this.stagePickerDialogEl.open) {
      this.touchControls.reset();
      this.stagePickerDialogEl.returnValue = '';
      this.stagePickerDialogEl.showModal();
      this.stageDeployBtn.focus();
    }
  }

  public closeStagePicker(): void {
    if (this.stagePickerDialogEl.open) {
      this.stagePickerDialogEl.returnValue = 'cancel';
      this.stagePickerDialogEl.close();
    }
  }

  public closeStagePickerForLaunch(): void {
    if (this.inCoopLobbyMode) {
      this.exitCoopLobbyUi();
    }
    if (this.stagePickerDialogEl.open) {
      this.stagePickerDialogEl.returnValue = 'deploy';
      this.stagePickerDialogEl.close();
    }
  }

  public closePauseMenuForHandoff(): void {
    if (this.pauseDialogEl.open) {
      this.pauseDialogEl.returnValue = 'handoff';
      this.pauseDialogEl.close();
    }
  }

  public isStagePickerOpen(): boolean {
    return this.stagePickerDialogEl.open;
  }

  public openPauseMenu(expandCoop = false): void {
    if (expandCoop) {
      this.coopDetailsEl.open = true;
    }
    if (!this.pauseDialogEl.open) {
      this.touchControls.reset();
      this.pauseDialogEl.returnValue = '';
      this.pauseDialogEl.showModal();
      this.pauseResumeBtn.focus();
      this.callbacks.onPauseMenuOpenChange(true);
    }
  }

  public closePauseMenu(): void {
    if (this.pauseDialogEl.open) {
      this.pauseDialogEl.returnValue = 'resume';
      this.pauseDialogEl.close();
    }
  }

  public isPauseMenuOpen(): boolean {
    return this.pauseDialogEl.open;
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
    this.roomInputEl.value = roomId;
  }

  public setAudioMutePressed(muted: boolean): void {
    this.muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    setBtnLabelWithKbd(this.muteBtn, muted ? 'Audio: Muted' : 'Audio: On', 'M');
  }

  public setShakePressed(enabled: boolean): void {
    this.shakeBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    this.shakeBtn.textContent = enabled ? 'Screen Shake: On' : 'Screen Shake: Off';
  }

  public setMouseSteerPressed(enabled: boolean): void {
    this.mouseSteerBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    this.mouseSteerBtn.textContent = enabled
      ? 'Hold-Mouse Move: On'
      : 'Hold-Mouse Move: Off';
  }

  public setThemeName(name: string): void {
    this.themeBtn.textContent = `Theme: ${name}`;
  }

  public isAnyModalOpen(): boolean {
    return (
      this.stagePickerDialogEl.open ||
      this.pauseDialogEl.open ||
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
    if (this.coopDetailsEl.open) {
      this.coopDetailsEl.open = false;
      return true;
    }
    return false;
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
    if (this.lobbyCountdownTimerId !== null) {
      window.clearInterval(this.lobbyCountdownTimerId);
      this.lobbyCountdownTimerId = null;
    }
    if (this.lobbyCopyTimerId !== null) {
      window.clearTimeout(this.lobbyCopyTimerId);
      this.lobbyCopyTimerId = null;
    }
    if (this.toastTimerId !== null) {
      window.clearTimeout(this.toastTimerId);
      this.toastTimerId = null;
    }
    if (this.crateBannerTimerId !== null) {
      window.clearTimeout(this.crateBannerTimerId);
      this.crateBannerTimerId = null;
    }
    this.scorecardDialog.dispose();
  }

  public update(
    hud: NullSwarmHudTelemetry | undefined,
    paused: boolean,
    localSlot: number,
    roomState: NullSwarmRoomState | null,
    seed: number,
  ): void {
    this.lastSeed = seed >>> 0 || 1;
    const isCoop = roomState !== null && roomState.phase === 'connected';
    const isHost = isCoop && roomState !== null && roomState.role === 'host';
    this.syncCoopLobbyUi(roomState);
    this.topbarEl.setAttribute('data-match-state', paused ? 'paused' : 'live');

    this.pauseSquadBtn.hidden = !isCoop;
    const nextPauseLabel = paused ? 'Resume Squad' : 'Pause Squad';
    if (nextPauseLabel !== this.lastPauseLabel) {
      this.lastPauseLabel = nextPauseLabel;
      setBtnLabelWithKbd(this.pauseSquadBtn, nextPauseLabel, 'Space');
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
          this.stagePickerDialogEl.open ||
          this.crateDialogEl.open ||
          this.pauseDialogEl.open;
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
        setBtnLabelWithKbd(
          this.pauseRebootBtn,
          isVictory ? 'Continue Endless' : `System Reboot (${hud.rebootCharges})`,
          'R',
        );
      }
      const rebootDisabled = !isVictory && hud.rebootCharges <= 0;
      this.rebootBtn.disabled = rebootDisabled;
      this.pauseRebootBtn.disabled = rebootDisabled;

      // Sync native Cyber Scorecard <dialog> automatically on Victory / Defeat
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

    if (
      roomState !== null &&
      roomState.phase === 'connected' &&
      roomState.roomId !== null
    ) {
      this.roomInfoEl.textContent = `Room ${roomState.roomId} · P${roomState.slot} (${roomState.connectedPlayerCount}/${roomState.config.playerCount}) · ${STAGE_LAYOUT_LABELS[roomState.config.stageLayout]}`;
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
