import type {
  NullSwarmRoomState,
  PeerLinkState,
} from '../game/net/roomClient.ts';
import {
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_LABELS,
  isValidStageLayout,
} from '../game/sim/config.ts';
import type { StageLayoutId } from '../game/sim/config.ts';
import {
  STAGE_PICKER_OPTIONS,
  bindDialogLightDismissFallback,
  setBtnLabelWithKbd,
} from './hudHelpers.ts';
import { createP2pTransportControl } from './p2pControl.ts';
import type { P2pTransportControl } from './p2pControl.ts';

export { setBtnLabelWithKbd };

export interface PauseSettingsDialogCallbacks {
  readonly onPauseMenuOpenChange: (open: boolean) => void;
  readonly onTogglePause: () => void;
  readonly onToggleMute: () => void;
  readonly onToggleShake: () => void;
  readonly onToggleMouseSteer: () => void;
  readonly onCycleTheme: () => void;
  readonly onReboot: () => void;
  readonly onOpenScorecard: () => void;
  readonly onOpenStagePicker: () => void;
  readonly onRestartSolo: () => void;
  readonly onJoinRoom: (
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
  ) => void;
  readonly onLeaveRoom: () => void;
  readonly onToggleP2p?: (enabled: boolean) => void;
  readonly onRewindSafeSpot: (tick: number) => void;
  readonly onExportDiagnostics?: () => void;
  readonly onWillOpen: () => void;
}

export interface PauseSettingsUpdateInput {
  readonly isCoop: boolean;
  readonly paused: boolean;
  readonly roomState: NullSwarmRoomState | null;
  readonly p2pEnabled?: boolean;
  readonly peerLinks?: readonly PeerLinkState[];
  readonly reboot?: {
    readonly charges: number;
    readonly isVictory: boolean;
  };
}

export interface PauseRoomDisplay {
  readonly infoText: string;
  readonly safeSpotTick: number | null;
  readonly safeSpotLabel: string | null;
}

export function formatPauseRoomInfo(
  roomState: NullSwarmRoomState | null,
): PauseRoomDisplay {
  if (
    roomState !== null &&
    roomState.phase === 'connected' &&
    roomState.roomId !== null
  ) {
    const infoText = `Room ${roomState.roomId} · P${roomState.slot} (${roomState.connectedPlayerCount}/${roomState.config.playerCount}) · ${STAGE_LAYOUT_LABELS[roomState.config.stageLayout]}`;
    const latestSafeSpot =
      roomState.latestSafeSpots[roomState.latestSafeSpots.length - 1];
    if (latestSafeSpot !== undefined) {
      return {
        infoText,
        safeSpotTick: latestSafeSpot.tick,
        safeSpotLabel: `Safe-Spot @t${latestSafeSpot.tick}`,
      };
    }
    return {
      infoText,
      safeSpotTick: null,
      safeSpotLabel: null,
    };
  }
  if (roomState !== null && roomState.phase === 'connecting') {
    return {
      infoText: 'Connecting to Co-op Relay...',
      safeSpotTick: null,
      safeSpotLabel: null,
    };
  }
  return {
    infoText: '1P Solo · 30 Hz',
    safeSpotTick: null,
    safeSpotLabel: null,
  };
}

/**
 * Native `<dialog>` — Pause / Gear Menu housing Audio, Screen Shake, Mouse Steer,
 * Theme, Run Actions, and the collapsible Co-op Relay panel.
 */
export class PauseSettingsDialog {
  public readonly rootEl: HTMLDialogElement;

  private readonly callbacks: PauseSettingsDialogCallbacks;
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
  private readonly coopP2pControl: P2pTransportControl;
  private readonly safeSpotBtn: HTMLButtonElement;
  private readonly exportDiagBtn: HTMLButtonElement;

  private selectedStageLayout: StageLayoutId = STAGE_LAYOUT_CORRIDOR_H;
  private latestSafeSpotTick: number | null = null;
  private lastPauseLabel = '';
  private lastRebootCount = -1;
  private lastRebootVictory = false;
  private p2pEnabled = false;
  private disposed = false;

  public constructor(callbacks: PauseSettingsDialogCallbacks) {
    this.callbacks = callbacks;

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
    pauseResumeBtn.addEventListener('click', () => this.close());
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
      this.close();
      callbacks.onReboot();
    });
    this.pauseRebootBtn = pauseRebootBtn;

    const scorecardBtn = document.createElement('button');
    scorecardBtn.type = 'button';
    scorecardBtn.className = 'ns-btn ns-btn-scorecard';
    scorecardBtn.textContent = 'Scorecard / .nswm';
    scorecardBtn.addEventListener('click', () => {
      this.closeForHandoff();
      callbacks.onOpenScorecard();
    });

    const changeStageBtn = document.createElement('button');
    changeStageBtn.type = 'button';
    changeStageBtn.className = 'ns-btn ns-btn-stage-picker';
    changeStageBtn.textContent = 'Stage Picker';
    changeStageBtn.addEventListener('click', () => {
      this.closeForHandoff();
      callbacks.onOpenStagePicker();
    });

    const restartBtn = document.createElement('button');
    restartBtn.type = 'button';
    restartBtn.className = 'ns-btn ns-btn-restart';
    restartBtn.textContent = 'New Seed';
    restartBtn.addEventListener('click', () => {
      this.closeForHandoff();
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
    summary.textContent = 'Co-op Relay (2–4P Rollback)';
    coopDetails.appendChild(summary);

    const roomInfo = document.createElement('span');
    roomInfo.className = 'ns-room-info';
    roomInfo.textContent = '1P Solo · 30 Hz';
    this.roomInfoEl = roomInfo;

    const coopP2pControl = createP2pTransportControl({
      idPrefix: 'ns-coop-p2p',
      rowClassName: 'ns-coop-p2p-row',
      hidePillWhenDisconnected: true,
      onToggle: (enabled) => {
        this.p2pEnabled = enabled;
        callbacks.onToggleP2p?.(this.p2pEnabled);
      },
    });
    this.coopP2pControl = coopP2pControl;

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
      this.closeForHandoff();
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

    const exportDiagBtn = document.createElement('button');
    exportDiagBtn.type = 'button';
    exportDiagBtn.className = 'ns-btn ns-btn-export-diag';
    exportDiagBtn.textContent = 'Export Diagnostics';
    exportDiagBtn.hidden = true;
    exportDiagBtn.addEventListener('click', () => {
      callbacks.onExportDiagnostics?.();
    });
    this.exportDiagBtn = exportDiagBtn;

    form.addEventListener('submit', (evt) => {
      evt.preventDefault();
      const id = roomInput.value.trim();
      const count = Number.parseInt(playerSelect.value, 10) || 2;
      const parsedStage = Number.parseInt(coopStageSelect.value, 10);
      const stageLayout: StageLayoutId = isValidStageLayout(parsedStage)
        ? parsedStage
        : this.selectedStageLayout;
      if (id.length > 0) {
        this.setSelectedStageLayout(stageLayout);
        this.closeForHandoff();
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
      exportDiagBtn,
    );
    coopDetails.append(roomInfo, coopP2pControl.rootEl, form);
    this.coopDetailsEl = coopDetails;

    const controlsCheat = document.createElement('p');
    controlsCheat.className = 'ns-pause-controls';
    controlsCheat.textContent =
      'Move: WASD / Arrows / Hold Click · Dash: Shift · Draft: 1 / 2 / 3 · Reboot: R · Mute: M · Pause: Esc / Space';

    pauseDialog.append(
      pauseHead,
      settingsGrid,
      runActionsRow,
      coopDetails,
      controlsCheat,
    );
    pauseDialog.addEventListener('close', () => {
      const rv = pauseDialog.returnValue;
      pauseDialog.returnValue = '';
      if (this.disposed) {
        return;
      }
      if (rv !== 'handoff') {
        this.callbacks.onPauseMenuOpenChange(false);
      }
    });
    this.rootEl = pauseDialog;
  }

  public isOpen(): boolean {
    return this.rootEl.open;
  }

  public open(expandCoop = false): void {
    if (expandCoop) {
      this.coopDetailsEl.open = true;
    }
    if (!this.rootEl.open) {
      this.callbacks.onWillOpen();
      this.rootEl.returnValue = '';
      this.rootEl.showModal();
      this.pauseResumeBtn.focus();
      this.callbacks.onPauseMenuOpenChange(true);
    }
  }

  public close(): void {
    if (this.rootEl.open) {
      this.rootEl.returnValue = 'resume';
      this.rootEl.close();
    }
  }

  public closeForHandoff(): void {
    if (this.rootEl.open) {
      this.rootEl.returnValue = 'handoff';
      this.rootEl.close();
    }
  }

  public closeCoopPanelIfOpen(): boolean {
    if (this.coopDetailsEl.open) {
      this.coopDetailsEl.open = false;
      return true;
    }
    return false;
  }

  public setDefaultRoomId(roomId: string): void {
    this.roomInputEl.value = roomId;
  }

  public setSelectedStageLayout(layoutId: StageLayoutId): void {
    this.selectedStageLayout = layoutId;
    this.coopStageSelectEl.value = String(layoutId);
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

  public setP2pEnabled(enabled: boolean): void {
    this.p2pEnabled = enabled;
    this.coopP2pControl.setEnabled(enabled);
  }

  public update(input: PauseSettingsUpdateInput): void {
    this.pauseSquadBtn.hidden = !input.isCoop;
    const nextPauseLabel = input.paused ? 'Resume Squad' : 'Pause Squad';
    if (nextPauseLabel !== this.lastPauseLabel) {
      this.lastPauseLabel = nextPauseLabel;
      setBtnLabelWithKbd(this.pauseSquadBtn, nextPauseLabel, 'Space');
    }

    if (input.reboot !== undefined) {
      const { charges, isVictory } = input.reboot;
      if (charges !== this.lastRebootCount || isVictory !== this.lastRebootVictory) {
        this.lastRebootCount = charges;
        this.lastRebootVictory = isVictory;
        setBtnLabelWithKbd(
          this.pauseRebootBtn,
          isVictory ? 'Continue Endless' : `System Reboot (${charges})`,
          'R',
        );
      }
      this.pauseRebootBtn.disabled = !isVictory && charges <= 0;
    }

    const display = formatPauseRoomInfo(input.roomState);
    this.roomInfoEl.textContent = display.infoText;
    this.latestSafeSpotTick = display.safeSpotTick;
    if (display.safeSpotLabel !== null) {
      this.safeSpotBtn.hidden = false;
      this.safeSpotBtn.textContent = display.safeSpotLabel;
    } else {
      this.safeSpotBtn.hidden = true;
    }

    const isConnected =
      input.roomState !== null && input.roomState.phase === 'connected';
    const effectiveP2p = input.p2pEnabled ?? this.p2pEnabled;
    this.p2pEnabled = effectiveP2p;
    this.coopP2pControl.sync(
      input.roomState,
      effectiveP2p,
      input.peerLinks ?? [],
    );

    const hasDesync =
      isConnected &&
      input.roomState !== null &&
      input.roomState.desyncAlert !== null;
    this.exportDiagBtn.hidden = !isConnected;
    this.exportDiagBtn.textContent = hasDesync
      ? 'Export Desync Bundle'
      : 'Export Diagnostics';
    this.exportDiagBtn.classList.toggle('ns-btn-accent', hasDesync);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.rootEl.open) {
      this.rootEl.close();
    }
  }
}
