import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_TICK_HZ,
  SIM_VERSION,
  STAGE_LAYOUT_LABELS,
} from '../game/sim/config.ts';
import type {
  MatchStatus,
  NullSwarmHudTelemetry,
} from '../game/sim/config.ts';
import { formatArsenalSummary } from './hudHelpers.ts';

export interface ScorecardSyncInput {
  readonly hud: NullSwarmHudTelemetry;
  readonly localSlot: number;
  readonly seed: number;
  readonly isCoop: boolean;
  readonly isHost?: boolean;
}

export interface MatchScorecardCallbacks {
  readonly onReboot: () => void;
  readonly onRetrySameSeed: () => void;
  readonly onNewSeed: () => void;
  readonly onResume: () => void;
  readonly onExportReplay: () => void;
  readonly onVerifyReplayBytes: (bytes: Uint8Array, filename: string) => void;
  readonly onReturnToLobby?: () => void;
}

const COPY_FEEDBACK_MS = 2500;

function formatClock(ticks: number): string {
  const totalSec = Math.max(0, Math.floor(ticks / SIM_TICK_HZ));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatInt(n: number): string {
  return new Intl.NumberFormat().format(n);
}

/**
 * Format a compact, paste-ready plain-text run summary for playtest notes & sharing.
 */
export function formatNullSwarmRunSummary(input: ScorecardSyncInput): string {
  const { hud, localSlot, seed, isCoop } = input;
  const outcome =
    hud.matchStatus === MATCH_STATUS_VICTORY
      ? 'CLIMAX CLEARED'
      : hud.matchStatus === MATCH_STATUS_DEFEAT
        ? 'SQUAD DOWN'
        : 'IN PROGRESS';
  const stageLabel = STAGE_LAYOUT_LABELS[hud.resolvedStageLayout];
  const mode = isCoop
    ? `Co-op (${hud.runners.length}P) · ${stageLabel}`
    : `Solo · ${stageLabel}`;
  const runner = hud.runners.find((r) => r.slot === localSlot) ?? hud.runners[0];
  const arsenal =
    runner !== undefined
      ? formatArsenalSummary(runner.weaponLevels, runner.evolvedWeaponMask)
      : 'PULSE 1';
  const surge = hud.endlessMode
    ? `Surge ${hud.surgeWave} (ENDLESS)`
    : `Surge ${hud.surgeWave}`;

  return [
    `Null Swarm Run Summary (v${SIM_VERSION})`,
    `Outcome: ${outcome}`,
    `Mode: ${mode}`,
    `Time Survived: ${formatClock(hud.waveClockTicks)}`,
    `Surge Reached: ${surge}`,
    `Enemies Defeated: ${formatInt(hud.totalKills)}`,
    `Bosses Cleared: ${formatInt(hud.bossDefeatedCount)}`,
    `Team Level: Lvl ${formatInt(hud.teamLevel)}`,
    `System Reboots: ${hud.totalReboots} used · ${hud.rebootCharges} left`,
    `Active Arsenal: ${arsenal}`,
    `Run Seed: ${seed >>> 0}`,
  ].join('\n');
}

function legacyCopyInsideDialog(text: string, container: HTMLElement): boolean {
  if (typeof document.execCommand !== 'function') {
    return false;
  }
  const previousFocus = document.activeElement;
  const field = document.createElement('textarea');
  field.name = 'ns-copy-scratch';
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

function createStatRow(label: string): {
  readonly row: HTMLDivElement;
  readonly val: HTMLElement;
} {
  const row = document.createElement('div');
  row.className = 'ns-scorecard-stat';
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = '—';
  row.append(dt, dd);
  return { row, val: dd };
}

/**
 * Native `<dialog>` "One More Run" Cyber Scorecard with `.nswm` replay export & import verification.
 * Follows Modern Web Guidance top-layer modal semantics (`showModal()`, native focus containment,
 * `returnValue` reset on `close`, `@starting-style` + `overlay` + `allow-discrete` transitions).
 */
export class MatchScorecardDialog {
  public readonly rootEl: HTMLDialogElement;
  private readonly callbacks: MatchScorecardCallbacks;
  private readonly titleEl: HTMLHeadingElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly timeVal: HTMLElement;
  private readonly surgeVal: HTMLElement;
  private readonly killsVal: HTMLElement;
  private readonly bossVal: HTMLElement;
  private readonly levelVal: HTMLElement;
  private readonly rebootsVal: HTMLElement;
  private readonly arsenalVal: HTMLElement;
  private readonly seedVal: HTMLElement;
  private readonly replayStatusEl: HTMLParagraphElement;
  private readonly copySummaryBtn: HTMLButtonElement;
  private readonly copyStatusEl: HTMLParagraphElement;
  private readonly copyFallbackEl: HTMLTextAreaElement;
  private readonly fileInputEl: HTMLInputElement;

  private readonly rebootBtn: HTMLButtonElement;
  private readonly returnLobbyBtn: HTMLButtonElement;
  private readonly retrySameBtn: HTMLButtonElement;
  private readonly newSeedBtn: HTMLButtonElement;
  private readonly resumeBtn: HTMLButtonElement;

  private dismissedOutcome: MatchStatus = MATCH_STATUS_ACTIVE;
  private manualOpen = false;
  private lastInput: ScorecardSyncInput | null = null;
  private copyStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private copyGeneration = 0;
  private lastCopyAnnouncement = '';

  public constructor(callbacks: MatchScorecardCallbacks) {
    this.callbacks = callbacks;

    const dialog = document.createElement('dialog');
    dialog.className = 'ns-scorecard-dialog';
    dialog.setAttribute('aria-labelledby', 'ns-scorecard-title');
    dialog.setAttribute('closedby', 'closerequest');

    const title = document.createElement('h2');
    title.id = 'ns-scorecard-title';
    title.className = 'ns-scorecard-title';
    title.textContent = 'RUN SCORECARD';

    const subtitle = document.createElement('p');
    subtitle.className = 'ns-scorecard-subtitle';
    subtitle.textContent = 'Deterministic 30 Hz cyber survivor telemetry & .nswm replay verifier.';

    const stats = document.createElement('dl');
    stats.className = 'ns-scorecard-stats';

    const timeRow = createStatRow('Time Survived');
    const surgeRow = createStatRow('Surge Reached');
    const killsRow = createStatRow('Enemies Defeated');
    const bossRow = createStatRow('Bosses Cleared');
    const levelRow = createStatRow('Team Level');
    const rebootsRow = createStatRow('System Reboots');
    const arsenalRow = createStatRow('Active Arsenal');
    arsenalRow.row.classList.add('ns-scorecard-stat-wide');
    const seedRow = createStatRow('Run Seed');
    seedRow.val.setAttribute('translate', 'no');
    seedRow.row.classList.add('ns-scorecard-stat-wide');

    stats.append(
      timeRow.row,
      surgeRow.row,
      killsRow.row,
      bossRow.row,
      levelRow.row,
      rebootsRow.row,
      arsenalRow.row,
      seedRow.row,
    );

    const replayStatus = document.createElement('p');
    replayStatus.className = 'ns-scorecard-replay-status';
    replayStatus.setAttribute('role', 'status');
    replayStatus.setAttribute('aria-live', 'polite');
    replayStatus.hidden = true;

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.nswm,application/octet-stream';
    fileInput.className = 'ns-sr-only';
    fileInput.setAttribute('aria-label', 'Import .nswm replay file for verification');
    const MAX_NSWM_IMPORT_BYTES = 2 * 1024 * 1024;
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file === undefined) return;
      if (file.size > MAX_NSWM_IMPORT_BYTES) {
        this.setReplayStatus(
          `Rejected ${file.name}: file exceeds 2 MiB replay limit (${file.size} B)`,
          false,
        );
        return;
      }
      void file
        .arrayBuffer()
        .then((buf) => {
          this.callbacks.onVerifyReplayBytes(new Uint8Array(buf), file.name);
        })
        .catch((err: unknown) => {
          this.setReplayStatus(
            `Failed to read ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
            false,
          );
        });
    });

    const replayBar = document.createElement('div');
    replayBar.className = 'ns-scorecard-replay-bar';

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'ns-btn';
    exportBtn.textContent = 'Export .nswm';
    exportBtn.addEventListener('click', () => this.callbacks.onExportReplay());

    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'ns-btn';
    importBtn.textContent = 'Import & Verify .nswm';
    importBtn.addEventListener('click', () => fileInput.click());

    const copySummaryBtn = document.createElement('button');
    copySummaryBtn.type = 'button';
    copySummaryBtn.className = 'ns-btn ns-btn-copy-summary';
    copySummaryBtn.textContent = 'Copy Run Summary';
    copySummaryBtn.title = 'Copy structured run telemetry for playtest notes or sharing';
    copySummaryBtn.addEventListener('click', () => {
      void this.handleCopyRunSummary();
    });

    const copyStatus = document.createElement('p');
    copyStatus.className = 'ns-scorecard-copy-status';
    copyStatus.setAttribute('role', 'status');
    copyStatus.setAttribute('aria-live', 'polite');
    copyStatus.dataset['visible'] = 'false';

    const copyFallback = document.createElement('textarea');
    copyFallback.id = 'ns-scorecard-copy-fallback';
    copyFallback.name = 'ns-scorecard-copy-fallback';
    copyFallback.className = 'ns-scorecard-copy-fallback';
    copyFallback.readOnly = true;
    copyFallback.rows = 5;
    copyFallback.hidden = true;
    copyFallback.setAttribute('aria-label', 'Run summary text');
    copyFallback.addEventListener('focus', () => {
      copyFallback.select();
    });

    replayBar.append(copySummaryBtn, exportBtn, importBtn, fileInput);

    const actionsForm = document.createElement('form');
    actionsForm.method = 'dialog';
    actionsForm.className = 'ns-scorecard-actions';

    const rebootBtn = document.createElement('button');
    rebootBtn.type = 'submit';
    rebootBtn.value = 'reboot';
    rebootBtn.className = 'ns-btn ns-btn-reboot ns-scorecard-btn';
    rebootBtn.textContent = 'System Reboot';

    const returnLobbyBtn = document.createElement('button');
    returnLobbyBtn.type = 'submit';
    returnLobbyBtn.value = 'return-lobby';
    returnLobbyBtn.className = 'ns-btn ns-btn-accent ns-scorecard-btn ns-scorecard-lobby-btn';
    returnLobbyBtn.textContent = 'Return to Lobby';
    returnLobbyBtn.hidden = true;
    returnLobbyBtn.disabled = true;

    const retrySameBtn = document.createElement('button');
    retrySameBtn.type = 'submit';
    retrySameBtn.value = 'retry-seed';
    retrySameBtn.className = 'ns-btn ns-btn-accent ns-scorecard-btn';
    retrySameBtn.textContent = 'Retry Same Seed';

    const newSeedBtn = document.createElement('button');
    newSeedBtn.type = 'submit';
    newSeedBtn.value = 'new-seed';
    newSeedBtn.className = 'ns-btn ns-scorecard-btn';
    newSeedBtn.textContent = 'New Seed';

    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'submit';
    resumeBtn.value = 'resume';
    resumeBtn.className = 'ns-btn ns-scorecard-btn';
    resumeBtn.textContent = 'Close';

    actionsForm.append(rebootBtn, returnLobbyBtn, retrySameBtn, newSeedBtn, resumeBtn);
    dialog.append(
      title,
      subtitle,
      stats,
      replayStatus,
      copyStatus,
      copyFallback,
      replayBar,
      actionsForm,
    );

    dialog.addEventListener('close', () => {
      this.clearCopyFeedback();
      const action = dialog.returnValue;
      dialog.returnValue = '';
      const wasManual = this.manualOpen;
      this.manualOpen = false;

      if (action === 'reboot') {
        this.dismissedOutcome = MATCH_STATUS_ACTIVE;
        this.callbacks.onReboot();
        return;
      }
      if (action === 'return-lobby') {
        this.dismissedOutcome = MATCH_STATUS_ACTIVE;
        this.callbacks.onReturnToLobby?.();
        return;
      }
      if (action === 'retry-seed') {
        this.dismissedOutcome = MATCH_STATUS_ACTIVE;
        this.callbacks.onRetrySameSeed();
        return;
      }
      if (action === 'new-seed') {
        this.dismissedOutcome = MATCH_STATUS_ACTIVE;
        this.callbacks.onNewSeed();
        return;
      }

      if (!wasManual) {
        const outcomeAttr = dialog.dataset['outcome'];
        if (outcomeAttr === 'victory') {
          this.dismissedOutcome = MATCH_STATUS_VICTORY;
        } else if (outcomeAttr === 'defeat') {
          this.dismissedOutcome = MATCH_STATUS_DEFEAT;
        }
      }
      this.callbacks.onResume();
    });

    this.rootEl = dialog;
    this.titleEl = title;
    this.subtitleEl = subtitle;
    this.timeVal = timeRow.val;
    this.surgeVal = surgeRow.val;
    this.killsVal = killsRow.val;
    this.bossVal = bossRow.val;
    this.levelVal = levelRow.val;
    this.rebootsVal = rebootsRow.val;
    this.arsenalVal = arsenalRow.val;
    this.seedVal = seedRow.val;
    this.replayStatusEl = replayStatus;
    this.copySummaryBtn = copySummaryBtn;
    this.copyStatusEl = copyStatus;
    this.copyFallbackEl = copyFallback;
    this.fileInputEl = fileInput;
    this.rebootBtn = rebootBtn;
    this.returnLobbyBtn = returnLobbyBtn;
    this.retrySameBtn = retrySameBtn;
    this.newSeedBtn = newSeedBtn;
    this.resumeBtn = resumeBtn;
  }

  public isOpen(): boolean {
    return this.rootEl.open;
  }

  public reset(): void {
    this.dismissedOutcome = MATCH_STATUS_ACTIVE;
    this.manualOpen = false;
    this.lastInput = null;
    this.replayStatusEl.hidden = true;
    this.replayStatusEl.textContent = '';
    this.clearCopyFeedback();
    if (this.rootEl.open) {
      this.rootEl.close();
    }
  }

  public setReplayStatus(message: string, ok: boolean): void {
    this.replayStatusEl.hidden = false;
    this.replayStatusEl.textContent = message;
    this.replayStatusEl.dataset['tone'] = ok ? 'ok' : 'error';
  }

  public openManual(input: ScorecardSyncInput): void {
    this.manualOpen = true;
    this.populate(input);
    if (!this.rootEl.open) {
      this.rootEl.returnValue = '';
      this.rootEl.showModal();
      const target =
        !this.returnLobbyBtn.hidden && !this.returnLobbyBtn.disabled
          ? this.returnLobbyBtn
          : this.retrySameBtn.disabled
            ? this.resumeBtn
            : this.retrySameBtn;
      target.focus();
    }
  }

  public sync(input: ScorecardSyncInput): void {
    const status = input.hud.matchStatus;
    if (status === MATCH_STATUS_ACTIVE) {
      this.dismissedOutcome = MATCH_STATUS_ACTIVE;
      if (this.rootEl.open && !this.manualOpen) {
        this.rootEl.close();
      } else if (this.rootEl.open && this.manualOpen) {
        this.populate(input);
      }
      return;
    }

    this.populate(input);

    if (!this.rootEl.open && this.dismissedOutcome !== status) {
      this.manualOpen = false;
      this.rootEl.returnValue = '';
      this.rootEl.showModal();
      const focusTarget =
        !this.rebootBtn.hidden && !this.rebootBtn.disabled
          ? this.rebootBtn
          : !this.returnLobbyBtn.hidden && !this.returnLobbyBtn.disabled
            ? this.returnLobbyBtn
            : status === MATCH_STATUS_VICTORY && !this.newSeedBtn.disabled
              ? this.newSeedBtn
              : !this.retrySameBtn.disabled
                ? this.retrySameBtn
                : this.resumeBtn;
      focusTarget.focus();
    }
  }

  private populate(input: ScorecardSyncInput): void {
    this.lastInput = input;
    const { hud, localSlot, seed, isCoop } = input;
    const isVictory = hud.matchStatus === MATCH_STATUS_VICTORY;
    const isDefeat = hud.matchStatus === MATCH_STATUS_DEFEAT;

    this.rootEl.dataset['outcome'] = isVictory
      ? 'victory'
      : isDefeat
        ? 'defeat'
        : 'active';

    const stageLabel = STAGE_LAYOUT_LABELS[hud.resolvedStageLayout];

    if (isVictory) {
      this.titleEl.textContent = 'CLIMAX CLEARED';
      this.subtitleEl.textContent = `${stageLabel} cleared — Kernel Warden neutralized. Continue Endless scaling or launch another seed.`;
    } else if (isDefeat) {
      this.titleEl.textContent = 'SQUAD DOWN';
      this.subtitleEl.textContent =
        hud.rebootCharges > 0
          ? `${stageLabel} · Trigger System Reboot to rewind -4s while keeping Level ${hud.teamLevel} & loadout.`
          : `${stageLabel} · Run terminated. Retry this exact seed or spin a fresh run.`;
    } else {
      this.titleEl.textContent = 'RUN SCORECARD & .NSWM REPLAY';
      this.subtitleEl.textContent = `${stageLabel} · Inspect live telemetry, export a tick-0 .nswm replay, or verify a saved run headlessly.`;
    }

    this.timeVal.textContent = formatClock(hud.waveClockTicks);
    this.surgeVal.textContent = hud.endlessMode
      ? `Surge ${hud.surgeWave} (ENDLESS)`
      : `Surge ${hud.surgeWave}`;
    this.killsVal.textContent = formatInt(hud.totalKills);
    this.bossVal.textContent = formatInt(hud.bossDefeatedCount);
    this.levelVal.textContent = `Lvl ${formatInt(hud.teamLevel)}`;
    this.rebootsVal.textContent = `${hud.totalReboots} used · ${hud.rebootCharges} left`;

    const runner =
      hud.runners.find((r) => r.slot === localSlot) ?? hud.runners[0];
    this.arsenalVal.textContent =
      runner !== undefined
        ? formatArsenalSummary(runner.weaponLevels, runner.evolvedWeaponMask)
        : 'PULSE 1';
    this.seedVal.textContent = String(seed >>> 0);

    if (isVictory && !hud.endlessMode) {
      this.rebootBtn.hidden = false;
      this.rebootBtn.disabled = false;
      this.rebootBtn.textContent = 'Continue Endless';
    } else if (isDefeat && hud.rebootCharges > 0) {
      this.rebootBtn.hidden = false;
      this.rebootBtn.disabled = false;
      this.rebootBtn.textContent = `System Reboot (${hud.rebootCharges})`;
    } else {
      this.rebootBtn.hidden = true;
    }

    const showReturnToLobby = isCoop && input.isHost === true;
    this.returnLobbyBtn.hidden = !showReturnToLobby;
    this.returnLobbyBtn.disabled = !showReturnToLobby;

    this.retrySameBtn.disabled = isCoop;
    this.newSeedBtn.disabled = isCoop;
    this.resumeBtn.textContent =
      hud.matchStatus === MATCH_STATUS_ACTIVE ? 'Resume Run' : 'Close';
  }

  private buildCurrentSummaryText(): string {
    if (this.lastInput !== null) {
      return formatNullSwarmRunSummary(this.lastInput);
    }
    return [
      `Null Swarm Run Summary (v${SIM_VERSION})`,
      `Outcome: ${this.titleEl.textContent ?? 'RUN'}`,
      `Time Survived: ${this.timeVal.textContent ?? '—'}`,
      `Surge Reached: ${this.surgeVal.textContent ?? '—'}`,
      `Enemies Defeated: ${this.killsVal.textContent ?? '—'}`,
      `Bosses Cleared: ${this.bossVal.textContent ?? '—'}`,
      `Team Level: ${this.levelVal.textContent ?? '—'}`,
      `System Reboots: ${this.rebootsVal.textContent ?? '—'}`,
      `Active Arsenal: ${this.arsenalVal.textContent ?? '—'}`,
      `Run Seed: ${this.seedVal.textContent ?? '—'}`,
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

    if (gen !== this.copyGeneration || !this.rootEl.open) {
      return;
    }

    if (!copied) {
      copied = legacyCopyInsideDialog(summary, this.rootEl);
    }

    if (copied) {
      this.announceCopyFeedback('Run summary copied', true, false);
      return;
    }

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

  public triggerImportPicker(): void {
    this.fileInputEl.click();
  }

  public dispose(): void {
    this.clearCopyFeedback();
    if (this.rootEl.open) {
      this.rootEl.close();
    }
  }
}
