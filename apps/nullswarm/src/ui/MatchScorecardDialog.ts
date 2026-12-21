import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_TICK_HZ,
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
}

export interface MatchScorecardCallbacks {
  readonly onReboot: () => void;
  readonly onRetrySameSeed: () => void;
  readonly onNewSeed: () => void;
  readonly onResume: () => void;
  readonly onExportReplay: () => void;
  readonly onVerifyReplayBytes: (bytes: Uint8Array, filename: string) => void;
}

function formatClock(ticks: number): string {
  const totalSec = Math.max(0, Math.floor(ticks / SIM_TICK_HZ));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatInt(n: number): string {
  return new Intl.NumberFormat().format(n);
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
  private readonly fileInputEl: HTMLInputElement;

  private readonly rebootBtn: HTMLButtonElement;
  private readonly retrySameBtn: HTMLButtonElement;
  private readonly newSeedBtn: HTMLButtonElement;
  private readonly resumeBtn: HTMLButtonElement;

  private dismissedOutcome: MatchStatus = MATCH_STATUS_ACTIVE;
  private manualOpen = false;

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

    replayBar.append(exportBtn, importBtn, fileInput);

    const actionsForm = document.createElement('form');
    actionsForm.method = 'dialog';
    actionsForm.className = 'ns-scorecard-actions';

    const rebootBtn = document.createElement('button');
    rebootBtn.type = 'submit';
    rebootBtn.value = 'reboot';
    rebootBtn.className = 'ns-btn ns-btn-reboot ns-scorecard-btn';
    rebootBtn.textContent = 'System Reboot';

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

    actionsForm.append(rebootBtn, retrySameBtn, newSeedBtn, resumeBtn);
    dialog.append(title, subtitle, stats, replayStatus, replayBar, actionsForm);

    dialog.addEventListener('close', () => {
      const action = dialog.returnValue;
      dialog.returnValue = '';
      const wasManual = this.manualOpen;
      this.manualOpen = false;

      if (action === 'reboot') {
        this.dismissedOutcome = MATCH_STATUS_ACTIVE;
        this.callbacks.onReboot();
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
    this.fileInputEl = fileInput;
    this.rebootBtn = rebootBtn;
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
    this.replayStatusEl.hidden = true;
    this.replayStatusEl.textContent = '';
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
      const target = this.retrySameBtn.disabled ? this.resumeBtn : this.retrySameBtn;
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
          : status === MATCH_STATUS_VICTORY && !this.newSeedBtn.disabled
            ? this.newSeedBtn
            : !this.retrySameBtn.disabled
              ? this.retrySameBtn
              : this.resumeBtn;
      focusTarget.focus();
    }
  }

  private populate(input: ScorecardSyncInput): void {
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

    this.retrySameBtn.disabled = isCoop;
    this.newSeedBtn.disabled = isCoop;
    this.resumeBtn.textContent =
      hud.matchStatus === MATCH_STATUS_ACTIVE ? 'Resume Run' : 'Close';
  }

  public triggerImportPicker(): void {
    this.fileInputEl.click();
  }
}
