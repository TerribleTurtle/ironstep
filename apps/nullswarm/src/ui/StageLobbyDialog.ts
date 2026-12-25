import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import { NULLSWARM_P2P_PRIVACY_NOTICE } from '../game/net/roomClient.ts';
import type {
  NullSwarmRoomState,
  PeerLinkState,
} from '../game/net/roomClient.ts';
import { STAGE_LAYOUT_CORRIDOR_H } from '../game/sim/config.ts';
import type { StageLayoutId } from '../game/sim/config.ts';
import { STAGE_PICKER_OPTIONS, createStagePreviewSvg } from './hudHelpers.ts';

export interface StageLobbyDialogCallbacks {
  readonly onDeployStage: (stageLayout: StageLayoutId, seed: number) => void;
  readonly onStagePickerCancel: () => void;
  readonly onOpenCoopRelay: () => void;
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
  readonly onToggleP2p?: (enabled: boolean) => void;
  readonly onStageSelectionChange: (layoutId: StageLayoutId) => void;
  readonly onWillOpen: () => void;
  readonly onBeforeLobbySync: () => void;
}

export interface LobbyCountdownDisplay {
  readonly active: boolean;
  readonly remainingSec: number;
  readonly text: string;
}

const ROOM_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789' as const;

export function generateInviteRoomId(): string {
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

export function buildInviteRoomUrl(
  roomId: string,
  origin: string = window.location.origin,
  pathname: string = window.location.pathname,
): string {
  return `${origin}${pathname}?room=${encodeURIComponent(roomId)}`;
}

export function parseStageSeed(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed >>> 0;
  }
  return fallback >>> 0 || 1;
}

export function parseLobbyPlayerCount(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 4) {
    return parsed;
  }
  return 2;
}

export function formatLobbyCountdown(
  countdownMs: number,
  syncedAtMs: number,
  nowMs: number,
  isHost: boolean,
): LobbyCountdownDisplay {
  let remainingMs = 0;
  if (countdownMs > 0 && syncedAtMs > 0) {
    const elapsed = Math.max(0, nowMs - syncedAtMs);
    remainingMs = Math.max(0, countdownMs - elapsed);
  }
  if (remainingMs > 0) {
    const sec = Math.max(1, Math.ceil(remainingMs / 1000));
    return {
      active: true,
      remainingSec: sec,
      text: `Launching in ${sec}s...`,
    };
  }
  if (countdownMs > 0) {
    return {
      active: true,
      remainingSec: 0,
      text: 'Deploying squad...',
    };
  }
  return {
    active: false,
    remainingSec: 0,
    text: isHost
      ? 'Waiting for squad · Ready up or press Deploy Now'
      : 'Waiting for squad · Click Ready to start countdown',
  };
}

/**
 * Native `<dialog>` — Unified Solo Stage Picker & Co-op Staging Lobby.
 * Follows Modern Web Guidance top-layer modal semantics (`showModal()`, native focus containment,
 * `returnValue` reset on `close`).
 */
export class StageLobbyDialog {
  public readonly rootEl: HTMLDialogElement;

  private readonly callbacks: StageLobbyDialogCallbacks;
  private readonly titleEl: HTMLHeadingElement;
  private readonly subEl: HTMLParagraphElement;
  private readonly lobbyStripEl: HTMLElement;
  private readonly lobbyRoomTagEl: HTMLSpanElement;
  private readonly lobbyCopyBtn: HTMLButtonElement;
  private readonly lobbyCopyStatusEl: HTMLSpanElement;
  private readonly lobbyPlayerCountSelectEl: HTMLSelectElement;
  private readonly lobbyP2pToggleEl: HTMLInputElement;
  private readonly lobbyP2pPillEl: HTMLSpanElement;
  private readonly lobbyP2pNoteEl: HTMLSpanElement;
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
  private p2pEnabled = false;
  private disposed = false;

  public constructor(callbacks: StageLobbyDialogCallbacks) {
    this.callbacks = callbacks;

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
    this.titleEl = spTitle;
    this.subEl = spSub;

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

    const lobbyP2pRow = document.createElement('div');
    lobbyP2pRow.className = 'ns-p2p-row ns-lobby-p2p-row';
    const lobbyP2pHead = document.createElement('div');
    lobbyP2pHead.className = 'ns-p2p-head';
    const lobbyP2pLabel = document.createElement('label');
    lobbyP2pLabel.className = 'ns-p2p-toggle-label';
    const lobbyP2pToggle = document.createElement('input');
    lobbyP2pToggle.id = 'ns-lobby-p2p-toggle';
    lobbyP2pToggle.className = 'ns-p2p-checkbox';
    lobbyP2pToggle.type = 'checkbox';
    lobbyP2pToggle.checked = false;
    lobbyP2pToggle.setAttribute('aria-describedby', 'ns-lobby-p2p-note');
    lobbyP2pToggle.addEventListener('change', () => {
      this.p2pEnabled = lobbyP2pToggle.checked;
      this.callbacks.onToggleP2p?.(this.p2pEnabled);
    });
    const lobbyP2pText = document.createElement('span');
    lobbyP2pText.textContent = 'Direct P2P (Low Ping)';
    lobbyP2pLabel.append(lobbyP2pToggle, lobbyP2pText);

    const lobbyP2pPill = document.createElement('span');
    lobbyP2pPill.className = 'ns-p2p-pill';
    lobbyP2pPill.setAttribute('data-transport', 'relay');
    lobbyP2pPill.textContent = 'RELAY';
    lobbyP2pHead.append(lobbyP2pLabel, lobbyP2pPill);

    const lobbyP2pNote = document.createElement('span');
    lobbyP2pNote.id = 'ns-lobby-p2p-note';
    lobbyP2pNote.className = 'ns-p2p-note';
    lobbyP2pNote.textContent = NULLSWARM_P2P_PRIVACY_NOTICE;
    lobbyP2pRow.append(lobbyP2pHead, lobbyP2pNote);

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

    lobbyStrip.append(lobbyTop, lobbyP2pRow, lobbyRoster, lobbyCountdown);
    this.lobbyStripEl = lobbyStrip;
    this.lobbyRoomTagEl = lobbyRoomTag;
    this.lobbyCopyBtn = lobbyCopyBtn;
    this.lobbyCopyStatusEl = lobbyCopyStatus;
    this.lobbyPlayerCountSelectEl = lobbyPlayerCountSelect;
    this.lobbyP2pToggleEl = lobbyP2pToggle;
    this.lobbyP2pPillEl = lobbyP2pPill;
    this.lobbyP2pNoteEl = lobbyP2pNote;
    this.lobbyRosterEl = lobbyRoster;
    this.lobbyCountdownEl = lobbyCountdown;

    const spGrid = document.createElement('div');
    spGrid.className = 'ns-stage-grid';
    spGrid.setAttribute('role', 'radiogroup');
    spGrid.setAttribute('aria-label', 'Stage layout');

    const stageRadioButtons: {
      readonly id: StageLayoutId;
      readonly btn: HTMLButtonElement;
    }[] = [];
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
      const next =
        ((Date.now() >>> 0) ^ Math.imul(this.lastSeed | 1, 2654435761)) >>> 0 || 1;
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
      if (this.rootEl.open) {
        this.rootEl.returnValue = 'coop';
        this.rootEl.close();
      }
      this.callbacks.onOpenCoopRelay();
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
      this.lobbyRoomId = roomId;
      this.copyInviteUrl(roomId);
      this.callbacks.onInviteFriends(
        roomId,
        playerCount,
        this.selectedStageLayout,
        seed,
      );
    });
    this.stageInviteBtn = spInviteBtn;

    const spCancelBtn = document.createElement('button');
    spCancelBtn.type = 'button';
    spCancelBtn.className = 'ns-btn';
    spCancelBtn.textContent = 'Back';
    spCancelBtn.hidden = true;
    spCancelBtn.addEventListener('click', () => {
      if (this.rootEl.open) {
        this.rootEl.returnValue = 'cancel';
        this.rootEl.close();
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
      this.callbacks.onLeaveLobby();
    });
    this.lobbyLeaveBtn = lobbyLeaveBtn;

    const lobbyReadyBtn = document.createElement('button');
    lobbyReadyBtn.type = 'button';
    lobbyReadyBtn.className = 'ns-btn ns-lobby-ready-btn';
    lobbyReadyBtn.setAttribute('aria-pressed', 'false');
    lobbyReadyBtn.textContent = 'Ready';
    lobbyReadyBtn.hidden = true;
    lobbyReadyBtn.addEventListener('click', () => {
      this.callbacks.onLobbyReadyToggle(!this.lobbyReadyState);
    });
    this.lobbyReadyBtn = lobbyReadyBtn;

    const lobbyLaunchBtn = document.createElement('button');
    lobbyLaunchBtn.type = 'button';
    lobbyLaunchBtn.className = 'ns-btn ns-btn-accent ns-lobby-launch-btn';
    lobbyLaunchBtn.textContent = 'Deploy Now';
    lobbyLaunchBtn.hidden = true;
    lobbyLaunchBtn.addEventListener('click', () => {
      this.callbacks.onLobbyStart();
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
      if (this.disposed) {
        return;
      }
      if (rv === 'deploy' || rv === 'coop' || this.inCoopLobbyMode) {
        return;
      }
      if (this.stagePickerBootMode) {
        this.callbacks.onDeployStage(this.selectedStageLayout, this.readStageSeed());
      } else {
        this.callbacks.onStagePickerCancel();
      }
    });
    this.rootEl = stageDialog;
  }

  public isOpen(): boolean {
    return this.rootEl.open;
  }

  public getSelectedStageLayout(): StageLayoutId {
    return this.selectedStageLayout;
  }

  public getLastSeed(): number {
    return this.lastSeed;
  }

  public setLastSeed(seed: number): void {
    this.lastSeed = seed >>> 0 || 1;
  }

  public setSelectedStageLayout(layoutId: StageLayoutId): void {
    this.selectStageOption(layoutId);
  }

  public setP2pEnabled(enabled: boolean): void {
    this.p2pEnabled = enabled;
    this.lobbyP2pToggleEl.checked = enabled;
  }

  public open(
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
    if (!this.rootEl.open) {
      this.callbacks.onWillOpen();
      this.rootEl.returnValue = '';
      this.rootEl.showModal();
      this.stageDeployBtn.focus();
    }
  }

  public close(): void {
    if (this.rootEl.open) {
      this.rootEl.returnValue = 'cancel';
      this.rootEl.close();
    }
  }

  public closeForLaunch(): void {
    if (this.inCoopLobbyMode) {
      this.exitCoopLobbyUi();
    }
    if (this.rootEl.open) {
      this.rootEl.returnValue = 'deploy';
      this.rootEl.close();
    }
  }

  public syncCoopLobby(
    roomState: NullSwarmRoomState | null,
    p2pEnabled = this.p2pEnabled,
    peerLinks: readonly PeerLinkState[] = [],
  ): void {
    this.p2pEnabled = p2pEnabled;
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

    this.callbacks.onBeforeLobbySync();

    this.rootEl.setAttribute('data-mode', 'coop-lobby');
    this.titleEl.textContent = 'NULL SWARM · CO-OP STAGING LOBBY';
    this.subEl.textContent = isHost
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
    this.lobbyP2pToggleEl.disabled = isSpectator;
    this.lobbyP2pToggleEl.checked = !isSpectator && p2pEnabled;
    this.lobbyP2pNoteEl.textContent = isSpectator
      ? 'Spectators always use WS Relay.'
      : NULLSWARM_P2P_PRIVACY_NOTICE;
    const transport = summarizeNetTransport(roomState, peerLinks, {
      p2pEnabled,
    });
    this.lobbyP2pPillEl.setAttribute('data-transport', transport.mode);
    this.lobbyP2pPillEl.textContent = transport.label;
    this.lobbyP2pPillEl.title = transport.title;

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

    if (!this.rootEl.open) {
      this.callbacks.onWillOpen();
      this.rootEl.returnValue = '';
      this.rootEl.showModal();
      (isHost ? this.lobbyLaunchBtn : this.lobbyReadyBtn).focus();
    } else if (!wasInLobby) {
      (isHost ? this.lobbyLaunchBtn : this.lobbyReadyBtn).focus();
    }

    this.syncLobbyCountdownTimer();
  }

  public dispose(): void {
    this.disposed = true;
    this.lobbyCopyGeneration++;
    if (this.lobbyCountdownTimerId !== null) {
      window.clearInterval(this.lobbyCountdownTimerId);
      this.lobbyCountdownTimerId = null;
    }
    if (this.lobbyCopyTimerId !== null) {
      window.clearTimeout(this.lobbyCopyTimerId);
      this.lobbyCopyTimerId = null;
    }
    if (this.rootEl.open) {
      this.rootEl.close();
    }
  }

  private selectStageOption(layoutId: StageLayoutId): void {
    this.selectedStageLayout = layoutId;
    this.callbacks.onStageSelectionChange(layoutId);
    for (const item of this.stageRadioButtons) {
      const checked = item.id === layoutId;
      item.btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      item.btn.tabIndex = checked ? 0 : -1;
    }
  }

  private readStageSeed(): number {
    const nextSeed = parseStageSeed(this.stageSeedInputEl.value, this.lastSeed);
    const parsed = Number.parseInt(this.stageSeedInputEl.value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      this.lastSeed = nextSeed;
    }
    return nextSeed;
  }

  private readLobbyPlayerCount(): number {
    return parseLobbyPlayerCount(this.lobbyPlayerCountSelectEl.value);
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
      if (gen !== this.lobbyCopyGeneration || this.disposed) {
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
    const display = formatLobbyCountdown(
      this.lobbyCountdownMs,
      this.lobbyCountdownSyncedAtMs,
      Date.now(),
      this.isLobbyHost,
    );
    this.lobbyCountdownEl.setAttribute(
      'data-active',
      display.active ? 'true' : 'false',
    );
    this.lobbyCountdownEl.setAttribute(
      'data-remaining-sec',
      String(display.remainingSec),
    );
    this.lobbyCountdownEl.textContent = display.text;
  }

  private syncLobbyCountdownTimer(): void {
    const shouldTick =
      this.inCoopLobbyMode && this.lobbyCountdownMs > 0 && this.rootEl.open;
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

    this.rootEl.setAttribute('data-mode', 'solo');
    this.titleEl.textContent = 'NULL SWARM · DEPLOYMENT SECTOR';
    this.subEl.textContent =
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

  private commitStageDeploy(): void {
    const seed = this.readStageSeed();
    if (this.rootEl.open) {
      this.rootEl.returnValue = 'deploy';
      this.rootEl.close();
    }
    this.callbacks.onDeployStage(this.selectedStageLayout, seed);
  }
}
