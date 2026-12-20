import { SIM_TICK_HZ } from '../engine/sim/types.ts';
import type { RoomClientState } from '../game/net/roomClient.ts';
import {
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
} from '../game/sim/config.ts';
import type { MatchStatus } from '../game/sim/config.ts';
import { formatMatchClock } from '../game/sim/hudFormat.ts';
import {
  createEl,
  createStatPair,
  formatInt,
  setDisabledIfChanged,
  setTextIfChanged,
} from './domUtils.ts';

const REWIND_RETRY_SEC = Math.trunc(MATCH_CONFIG.rewindRetryOffsetTicks / SIM_TICK_HZ);

export interface MatchOverlaySyncInput {
  readonly matchStatus: MatchStatus;
  readonly wave: number;
  readonly waveCount: number;
  readonly phaseLabel: string;
  readonly displayTick: number;
  readonly durationTicks: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly coreDamageTaken: number;
  readonly totalKilled: number;
  readonly peakIncomePerSec: number;
  readonly buildingsDestroyed: number;
  readonly pylonsLost: number;
  readonly seed: number;
  readonly isRemote: boolean;
  readonly lastKnownMinTick: number;
  readonly coopState: RoomClientState | undefined;
}

export interface MatchOverlayDialogCallbacks {
  readonly onRestartMatch: () => void;
  readonly onNewSeedMatch: () => void;
  readonly onRewindRetry: (targetTick: number) => void;
  readonly onContinueSandbox?: () => void;
  readonly onBeforeShowModal: () => void;
  readonly getRewindContext: () => {
    readonly isRemote: boolean;
    readonly lastKnownTick: number;
    readonly lastKnownMinTick: number;
  };
}

export class MatchOverlayDialog {
  public readonly root: HTMLDialogElement;
  private readonly callbacks: MatchOverlayDialogCallbacks;
  private readonly titleEl: HTMLHeadingElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly timeVal: HTMLElement;
  private readonly waveVal: HTMLElement;
  private readonly coreHpVal: HTMLElement;
  private readonly killsVal: HTMLElement;
  private readonly peakIncomeVal: HTMLElement;
  private readonly lostVal: HTMLElement;
  private readonly seedVal: HTMLElement;
  private readonly retrySameSeedBtn: HTMLButtonElement;
  private readonly newSeedBtn: HTMLButtonElement;
  private readonly rewindRetryBtn: HTMLButtonElement;
  private readonly continueBtn: HTMLButtonElement;
  private dismissedOutcome: MatchStatus = MATCH_STATUS_ACTIVE;

  public constructor(callbacks: MatchOverlayDialogCallbacks) {
    this.callbacks = callbacks;

    this.root = createEl('dialog', 'pf-match-dialog');
    this.root.setAttribute('aria-labelledby', 'pf-match-title');

    this.titleEl = createEl('h2', 'pf-match-title', 'VICTORY');
    this.titleEl.id = 'pf-match-title';
    this.subtitleEl = createEl(
      'p',
      'pf-match-subtitle',
      `Core held through the ${formatMatchClock(MATCH_CONFIG.durationTicks)} climax swarm.`,
    );

    const statsList = createEl('dl', 'pf-match-stats');
    const timeStat = createStatPair('Time Survived');
    const waveStat = createStatPair('Wave Reached');
    const coreHpStat = createStatPair('Core HP Left');
    const killsStat = createStatPair('Enemies Defeated');
    const peakIncomeStat = createStatPair('Peak Income/s');
    const lostStat = createStatPair('Buildings / Pylons Lost');
    const seedStat = createStatPair('Map Seed');
    seedStat.row.classList.add('pf-match-stat-wide');

    this.timeVal = timeStat.value;
    this.waveVal = waveStat.value;
    this.coreHpVal = coreHpStat.value;
    this.killsVal = killsStat.value;
    this.peakIncomeVal = peakIncomeStat.value;
    this.lostVal = lostStat.value;
    this.seedVal = seedStat.value;
    this.seedVal.setAttribute('translate', 'no');
    statsList.append(
      timeStat.row,
      waveStat.row,
      coreHpStat.row,
      killsStat.row,
      peakIncomeStat.row,
      lostStat.row,
      seedStat.row,
    );

    const actionsForm = createEl('form', 'pf-match-actions');
    actionsForm.method = 'dialog';

    this.retrySameSeedBtn = createEl(
      'button',
      'pf-btn pf-btn-accent pf-match-btn',
      'Retry Same Seed',
    );
    this.retrySameSeedBtn.type = 'submit';
    this.retrySameSeedBtn.value = 'retry-seed';
    this.retrySameSeedBtn.autofocus = true;

    this.newSeedBtn = createEl('button', 'pf-btn pf-match-btn', 'New Seed');
    this.newSeedBtn.type = 'submit';
    this.newSeedBtn.value = 'new-seed';

    this.rewindRetryBtn = createEl(
      'button',
      'pf-btn pf-btn-warn pf-match-btn',
      `Rewind ${REWIND_RETRY_SEC}s & Retry`,
    );
    this.rewindRetryBtn.type = 'submit';
    this.rewindRetryBtn.value = 'rewind-retry';

    this.continueBtn = createEl('button', 'pf-btn pf-match-btn', 'Continue Sandbox');
    this.continueBtn.type = 'submit';
    this.continueBtn.value = 'continue';

    actionsForm.append(
      this.retrySameSeedBtn,
      this.newSeedBtn,
      this.rewindRetryBtn,
      this.continueBtn,
    );
    this.root.append(this.titleEl, this.subtitleEl, statsList, actionsForm);

    this.root.addEventListener('close', () => {
      const action = this.root.returnValue;
      this.root.returnValue = '';

      const currentOutcome: MatchStatus =
        this.root.dataset['outcome'] === 'victory'
          ? MATCH_STATUS_VICTORY
          : MATCH_STATUS_DEFEAT;
      const ctx = this.callbacks.getRewindContext();

      if (action === 'retry-seed' || action === 'new-seed' || action === 'rewind-retry') {
        this.dismissedOutcome = ctx.isRemote ? currentOutcome : MATCH_STATUS_ACTIVE;
        if (action === 'retry-seed') {
          this.callbacks.onRestartMatch();
        } else if (action === 'new-seed') {
          this.callbacks.onNewSeedMatch();
        } else {
          const minFloor = ctx.isRemote ? 0 : ctx.lastKnownMinTick;
          const targetTick = Math.max(
            minFloor,
            ctx.lastKnownTick - MATCH_CONFIG.rewindRetryOffsetTicks,
          );
          this.callbacks.onRewindRetry(targetTick);
        }
        return;
      }

      if (action === 'continue') {
        this.callbacks.onContinueSandbox?.();
      }
      // 'continue' or Escape dismiss: keep modal closed until match resets or rewinds to active
      this.dismissedOutcome = currentOutcome;
    });
  }

  public isOpen(): boolean {
    return this.root.open;
  }

  public reset(): void {
    this.dismissedOutcome = MATCH_STATUS_ACTIVE;
    if (this.root.open) {
      this.root.close();
    }
  }

  public dismissForOutcome(status: MatchStatus): void {
    if (this.root.open) {
      this.dismissedOutcome = status;
      this.root.close();
    }
  }

  public sync(input: MatchOverlaySyncInput): void {
    const status = input.matchStatus;
    if (status === MATCH_STATUS_ACTIVE) {
      this.dismissedOutcome = MATCH_STATUS_ACTIVE;
      if (this.root.open) {
        this.root.close();
      }
      return;
    }

    const isVictory = status === MATCH_STATUS_VICTORY;
    this.root.dataset['outcome'] = isVictory ? 'victory' : 'defeat';
    this.titleEl.textContent = isVictory ? 'VICTORY' : 'DEFEAT';
    this.subtitleEl.textContent = isVictory
      ? `Core held for ${formatMatchClock(input.durationTicks)} — all ${input.waveCount} waves survived.`
      : `Core breached during Wave ${input.wave} (${input.phaseLabel}). Retry this canyon seed or rewind ${REWIND_RETRY_SEC}s to fortify the choke.`;

    this.timeVal.textContent = `${formatMatchClock(input.displayTick)} / ${formatMatchClock(input.durationTicks)}`;
    this.waveVal.textContent = `${input.wave} / ${input.waveCount} (${input.phaseLabel})`;
    this.coreHpVal.textContent = `${formatInt(input.coreHp)}/${formatInt(input.coreMaxHp)} (-${formatInt(input.coreDamageTaken)} dmg)`;
    this.killsVal.textContent = formatInt(input.totalKilled);
    this.peakIncomeVal.textContent = `+${formatInt(input.peakIncomePerSec)}/s`;
    this.lostVal.textContent = `${formatInt(input.buildingsDestroyed)} / ${formatInt(input.pylonsLost)}`;
    this.seedVal.textContent = String(input.seed);

    const coop = input.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const isCoopNonHost = isCoopConnected && coop?.role !== 'host';
    const isSpectator = isCoopConnected && coop?.role === 'spectator';
    const canRemoteRewind = isCoopConnected && !isSpectator;

    this.rewindRetryBtn.hidden =
      (input.isRemote ? input.displayTick <= 0 : input.displayTick <= input.lastKnownMinTick) ||
      (input.isRemote && !canRemoteRewind);

    setDisabledIfChanged(this.retrySameSeedBtn, isCoopNonHost);
    setDisabledIfChanged(this.newSeedBtn, isCoopNonHost);
    this.retrySameSeedBtn.title = isCoopNonHost
      ? 'Host-only in Co-op'
      : 'Restart this seed from 0:00';
    this.newSeedBtn.title = isCoopNonHost
      ? 'Host-only in Co-op'
      : 'Start a new deterministic seed';
    setTextIfChanged(
      this.continueBtn,
      isSpectator ? 'Close Scorecard' : 'Continue Sandbox',
    );

    // Emphasize New Seed on Victory and Retry Same Seed on Defeat (or Rewind / Close for guests & spectators)
    this.retrySameSeedBtn.classList.toggle('pf-btn-accent', !isVictory && !isCoopNonHost);
    this.newSeedBtn.classList.toggle('pf-btn-accent', isVictory && !isCoopNonHost);
    this.retrySameSeedBtn.autofocus = !isVictory && !isCoopNonHost;
    this.newSeedBtn.autofocus = isVictory && !isCoopNonHost;

    if (!this.root.open && this.dismissedOutcome !== status) {
      this.callbacks.onBeforeShowModal();
      this.root.returnValue = '';
      this.root.showModal();
      const preferredBtn = isVictory ? this.newSeedBtn : this.retrySameSeedBtn;
      const focusTarget = !preferredBtn.disabled
        ? preferredBtn
        : !this.rewindRetryBtn.hidden && !this.rewindRetryBtn.disabled
          ? this.rewindRetryBtn
          : this.continueBtn;
      focusTarget.focus();
    }
  }

  public dispose(): void {
    if (this.root.open) {
      this.root.close();
    }
  }
}
