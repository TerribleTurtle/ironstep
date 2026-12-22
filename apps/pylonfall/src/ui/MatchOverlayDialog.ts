import type { RoomClientState } from '../game/net/roomClient.ts';
import {
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_TICK_HZ,
  SIM_VERSION,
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
const COPY_FEEDBACK_MS = 2500;

/**
 * Format a compact, paste-ready plain-text run summary for playtest reports & sharing.
 */
export function formatPylonFallRunSummary(input: MatchOverlaySyncInput): string {
  const outcome =
    input.matchStatus === MATCH_STATUS_VICTORY ? 'VICTORY' : 'DEFEAT';
  const coop = input.coopState;
  const mode =
    coop?.phase === 'connected'
      ? `Co-op (${coop.connectedPlayerCount}/${coop.config.playerCount}, ${coop.role ?? 'player'})`
      : 'Solo';
  return [
    `Pylon Fall Run Summary (v${SIM_VERSION})`,
    `Outcome: ${outcome}`,
    `Mode: ${mode}`,
    `Time Survived: ${formatMatchClock(input.displayTick)} / ${formatMatchClock(input.durationTicks)}`,
    `Wave Reached: ${input.wave} / ${input.waveCount} (${input.phaseLabel})`,
    `Core HP Left: ${formatInt(input.coreHp)}/${formatInt(input.coreMaxHp)} (-${formatInt(input.coreDamageTaken)} dmg)`,
    `Enemies Defeated: ${formatInt(input.totalKilled)}`,
    `Peak Income/s: +${formatInt(input.peakIncomePerSec)}/s`,
    `Buildings / Pylons Lost: ${formatInt(input.buildingsDestroyed)} / ${formatInt(input.pylonsLost)}`,
    `Map Seed: ${input.seed}`,
  ].join('\n');
}

function legacyCopyInsideContainer(text: string, container: HTMLElement): boolean {
  if (typeof document.execCommand !== 'function') {
    return false;
  }
  const previousFocus = document.activeElement;
  const field = document.createElement('textarea');
  field.name = 'pf-copy-scratch';
  field.value = text;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText =
    'position:fixed;inset-block-start:0;inset-inline-start:0;opacity:0;pointer-events:none;inline-size:1px;block-size:1px;';
  container.append(field);
  field.focus({ preventScroll: true });
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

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
  readonly onReturnToLobby?: () => void;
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
  private readonly copySummaryBtn: HTMLButtonElement;
  private readonly copyStatusEl: HTMLParagraphElement;
  private readonly copyFallbackEl: HTMLTextAreaElement;
  private readonly retrySameSeedBtn: HTMLButtonElement;
  private readonly newSeedBtn: HTMLButtonElement;
  private readonly rewindRetryBtn: HTMLButtonElement;
  private readonly returnToLobbyBtn: HTMLButtonElement;
  private readonly continueBtn: HTMLButtonElement;
  private dismissedOutcome: MatchStatus = MATCH_STATUS_ACTIVE;
  private lastSyncInput: MatchOverlaySyncInput | null = null;
  private copyStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private copyGeneration = 0;
  private lastCopyAnnouncement = '';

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

    const summaryBar = createEl('div', 'pf-match-summary-bar');
    this.copySummaryBtn = createEl(
      'button',
      'pf-btn pf-match-copy-btn',
      'Copy Run Summary',
    );
    this.copySummaryBtn.type = 'button';
    this.copySummaryBtn.title = 'Copy structured run telemetry for playtest notes or sharing';
    this.copyStatusEl = createEl('p', 'pf-match-copy-status');
    this.copyStatusEl.setAttribute('role', 'status');
    this.copyStatusEl.setAttribute('aria-live', 'polite');
    this.copyStatusEl.dataset['visible'] = 'false';
    summaryBar.append(this.copySummaryBtn, this.copyStatusEl);

    this.copyFallbackEl = createEl('textarea', 'pf-match-copy-fallback');
    this.copyFallbackEl.id = 'pf-match-copy-fallback';
    this.copyFallbackEl.name = 'pf-match-copy-fallback';
    this.copyFallbackEl.readOnly = true;
    this.copyFallbackEl.rows = 5;
    this.copyFallbackEl.hidden = true;
    this.copyFallbackEl.setAttribute('aria-label', 'Run summary text');
    this.copyFallbackEl.addEventListener('focus', () => {
      this.copyFallbackEl.select();
    });

    this.copySummaryBtn.addEventListener('click', () => {
      void this.handleCopyRunSummary();
    });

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

    this.returnToLobbyBtn = createEl(
      'button',
      'pf-btn pf-match-btn pf-match-lobby-btn',
      'Return to Lobby',
    );
    this.returnToLobbyBtn.type = 'submit';
    this.returnToLobbyBtn.value = 'return-to-lobby';
    this.returnToLobbyBtn.hidden = true;

    this.continueBtn = createEl('button', 'pf-btn pf-match-btn', 'Continue Sandbox');
    this.continueBtn.type = 'submit';
    this.continueBtn.value = 'continue';

    actionsForm.append(
      this.retrySameSeedBtn,
      this.newSeedBtn,
      this.rewindRetryBtn,
      this.returnToLobbyBtn,
      this.continueBtn,
    );
    this.root.append(
      this.titleEl,
      this.subtitleEl,
      statsList,
      summaryBar,
      this.copyFallbackEl,
      actionsForm,
    );

    this.root.addEventListener('close', () => {
      this.clearCopyFeedback();
      const action = this.root.returnValue;
      this.root.returnValue = '';

      const currentOutcome: MatchStatus =
        this.root.dataset['outcome'] === 'victory'
          ? MATCH_STATUS_VICTORY
          : MATCH_STATUS_DEFEAT;
      const ctx = this.callbacks.getRewindContext();

      if (
        action === 'retry-seed' ||
        action === 'new-seed' ||
        action === 'rewind-retry' ||
        action === 'return-to-lobby'
      ) {
        this.dismissedOutcome = ctx.isRemote ? currentOutcome : MATCH_STATUS_ACTIVE;
        if (action === 'retry-seed') {
          this.callbacks.onRestartMatch();
        } else if (action === 'new-seed') {
          this.callbacks.onNewSeedMatch();
        } else if (action === 'return-to-lobby') {
          this.callbacks.onReturnToLobby?.();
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
    this.lastSyncInput = null;
    this.clearCopyFeedback();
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
    this.lastSyncInput = input;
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
    const isCoopHost = isCoopConnected && coop?.role === 'host';
    const isCoopNonHost = isCoopConnected && !isCoopHost;
    const isSpectator = isCoopConnected && coop?.role === 'spectator';
    const canRemoteRewind = isCoopConnected && !isSpectator;

    this.rewindRetryBtn.hidden =
      (input.isRemote ? input.displayTick <= 0 : input.displayTick <= input.lastKnownMinTick) ||
      (input.isRemote && !canRemoteRewind);
    this.returnToLobbyBtn.hidden = !isCoopHost;
    this.returnToLobbyBtn.title = 'Return squad to the pre-match Waiting Room (Host)';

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

  private buildCurrentSummaryText(): string {
    if (this.lastSyncInput !== null) {
      return formatPylonFallRunSummary(this.lastSyncInput);
    }
    return [
      `Pylon Fall Run Summary (v${SIM_VERSION})`,
      `Outcome: ${this.titleEl.textContent ?? 'RUN'}`,
      `Time Survived: ${this.timeVal.textContent ?? '—'}`,
      `Wave Reached: ${this.waveVal.textContent ?? '—'}`,
      `Core HP Left: ${this.coreHpVal.textContent ?? '—'}`,
      `Enemies Defeated: ${this.killsVal.textContent ?? '—'}`,
      `Peak Income/s: ${this.peakIncomeVal.textContent ?? '—'}`,
      `Buildings / Pylons Lost: ${this.lostVal.textContent ?? '—'}`,
      `Map Seed: ${this.seedVal.textContent ?? '—'}`,
    ].join('\n');
  }

  private clearCopyFeedback(): void {
    this.copyGeneration++;
    if (this.copyStatusTimer !== null) {
      clearTimeout(this.copyStatusTimer);
      this.copyStatusTimer = null;
    }
    this.copySummaryBtn.removeAttribute('data-copied');
    this.copySummaryBtn.removeAttribute('data-failed');
    this.copyStatusEl.dataset['visible'] = 'false';
    this.copyStatusEl.removeAttribute('data-tone');
    this.copyStatusEl.textContent = '';
    this.copyFallbackEl.hidden = true;
    this.copyFallbackEl.value = '';
  }

  private announceCopyFeedback(message: string, ok: boolean, keepFallback: boolean): void {
    if (this.copyStatusTimer !== null) {
      clearTimeout(this.copyStatusTimer);
      this.copyStatusTimer = null;
    }
    this.copySummaryBtn.removeAttribute('data-copied');
    this.copySummaryBtn.removeAttribute('data-failed');
    this.copyStatusEl.textContent = '';
    this.copyStatusEl.dataset['tone'] = ok ? 'ok' : 'fallback';
    this.copyStatusEl.dataset['visible'] = 'true';
    this.copySummaryBtn.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    if (!keepFallback) {
      this.copyFallbackEl.hidden = true;
      this.copyFallbackEl.value = '';
    }
    let nextMessage = message;
    if (nextMessage === this.lastCopyAnnouncement) {
      nextMessage += '\u00A0';
    }
    this.lastCopyAnnouncement = nextMessage;
    this.copyStatusEl.textContent = nextMessage;

    if (!keepFallback) {
      this.copyStatusTimer = setTimeout(() => {
        this.copyStatusTimer = null;
        this.copySummaryBtn.removeAttribute('data-copied');
        this.copySummaryBtn.removeAttribute('data-failed');
        this.copyStatusEl.dataset['visible'] = 'false';
        this.copyStatusEl.textContent = '';
      }, COPY_FEEDBACK_MS);
    }
  }

  private async handleCopyRunSummary(): Promise<void> {
    const gen = ++this.copyGeneration;
    const summary = this.buildCurrentSummaryText();
    this.copySummaryBtn.dataset['lastCopiedSummary'] = summary;

    let copied = false;
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard !== undefined &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(summary);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (gen !== this.copyGeneration || !this.root.open) {
      return;
    }

    if (!copied) {
      copied = legacyCopyInsideContainer(summary, this.root);
    }

    if (copied) {
      this.announceCopyFeedback('Run summary copied', true, false);
      return;
    }

    // Last-resort manual copy fallback when clipboard & execCommand are both blocked
    this.copyFallbackEl.value = summary;
    this.copyFallbackEl.hidden = false;
    this.copyFallbackEl.focus({ preventScroll: true });
    this.copyFallbackEl.select();
    this.announceCopyFeedback(
      'Clipboard blocked — press Ctrl+C / Cmd+C to copy',
      false,
      true,
    );
  }

  public dispose(): void {
    this.clearCopyFeedback();
    if (this.root.open) {
      this.root.close();
    }
  }
}
