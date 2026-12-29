import { WEAPON_COUNT } from '../game/sim/config.ts';
import type { NullSwarmDraftOfferHud } from '../game/sim/config.ts';
import {
  createPassiveIconSvg,
  createWeaponIconSvg,
  getDraftEvolutionHint,
} from './hudHelpers.ts';

export interface DraftOverlayViewCallbacks {
  readonly onPickDraft: (choice: 1 | 2 | 3) => void;
  readonly onWillOpenSoloModal: () => void;
}

export interface DraftOverlaySyncInput {
  readonly tick: number;
  readonly isMatchActive: boolean;
  readonly isSoloRun: boolean;
  readonly blockingOtherModal: boolean;
  readonly isScorecardOpen: boolean;
  readonly pendingDrafts: number;
  readonly draftOffers: readonly NullSwarmDraftOfferHud[];
  readonly weaponLevels: readonly number[];
  readonly passiveLevels: readonly number[];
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

/**
 * Cyber-Mod Level-Up Draft view:
 * - 1P Solo: native top-layer `<dialog class="ns-draft-dialog">` (pauses combat)
 * - 2–4P Co-op: non-blocking `<section class="ns-draft-strip">` (0 combat freezes)
 */
export class DraftOverlayView {
  public readonly coopStripEl: HTMLElement;
  public readonly soloDialogEl: HTMLDialogElement;

  private readonly callbacks: DraftOverlayViewCallbacks;
  private readonly coopHeaderEl: HTMLSpanElement;
  private readonly coopButtons: readonly HTMLButtonElement[];
  private readonly soloTitleEl: HTMLHeadingElement;
  private readonly soloButtons: readonly HTMLButtonElement[];

  private lastDraftSignature = '';
  private suppressedDraftTick = -1;

  public constructor(callbacks: DraftOverlayViewCallbacks) {
    this.callbacks = callbacks;

    // Non-blocking 2-4P Co-op Cyber-Mod Draft Strip (0 combat freezes)
    const coopStripEl = document.createElement('section');
    coopStripEl.className = 'ns-draft-strip';
    coopStripEl.setAttribute('aria-label', 'Co-op Cyber-Mod Draft');
    coopStripEl.hidden = true;

    const coopHeaderEl = document.createElement('span');
    coopHeaderEl.className = 'ns-draft-header';
    coopHeaderEl.textContent = 'CYBER-MOD DRAFT · Press 1 / 2 / 3';

    const coopRow = document.createElement('div');
    coopRow.className = 'ns-draft-cards';
    const coopButtons = createDraftCardButtons(callbacks.onPickDraft);
    coopRow.append(...coopButtons);
    coopStripEl.append(coopHeaderEl, coopRow);

    this.coopStripEl = coopStripEl;
    this.coopHeaderEl = coopHeaderEl;
    this.coopButtons = coopButtons;

    // Native <dialog> — 1P Solo Instant Level-Up Draft Pause
    const soloDialogEl = document.createElement('dialog');
    soloDialogEl.className = 'ns-draft-dialog';
    soloDialogEl.setAttribute('aria-labelledby', 'ns-solo-draft-title');
    soloDialogEl.setAttribute('closedby', 'none');
    soloDialogEl.addEventListener('cancel', (evt) => {
      evt.preventDefault();
    });

    const soloTitleEl = document.createElement('h2');
    soloTitleEl.id = 'ns-solo-draft-title';
    soloTitleEl.className = 'ns-draft-dialog-title';
    soloTitleEl.textContent = 'LEVEL UP · Choose Cyber-Mod [1 / 2 / 3]';

    const soloCards = document.createElement('div');
    soloCards.className = 'ns-draft-cards ns-draft-cards-modal';
    const soloButtons = createDraftCardButtons(callbacks.onPickDraft);
    if (soloButtons[0] !== undefined) {
      soloButtons[0].autofocus = true;
    }
    soloCards.append(...soloButtons);
    soloDialogEl.append(soloTitleEl, soloCards);

    this.soloDialogEl = soloDialogEl;
    this.soloTitleEl = soloTitleEl;
    this.soloButtons = soloButtons;
  }

  public isSoloOpen(): boolean {
    return this.soloDialogEl.open;
  }

  /** Immediately close the 1P solo draft modal after a pick so the worker can resume cleanly. */
  public closeSoloForPick(currentTick: number): void {
    this.suppressedDraftTick = currentTick;
    this.lastDraftSignature = '';
    if (this.soloDialogEl.open) {
      this.soloDialogEl.close();
    }
  }

  public resetSuppression(): void {
    this.suppressedDraftTick = -1;
    this.lastDraftSignature = '';
    if (this.soloDialogEl.open) {
      this.soloDialogEl.close();
    }
  }

  public sync(input: DraftOverlaySyncInput): void {
    if (!input.isMatchActive && this.soloDialogEl.open) {
      this.soloDialogEl.close();
    }

    const hasPending =
      input.isMatchActive &&
      input.pendingDrafts > 0 &&
      input.draftOffers.length === 3;
    if (input.tick !== this.suppressedDraftTick) {
      this.suppressedDraftTick = -1;
    }
    const soloModalMode =
      hasPending &&
      input.isSoloRun &&
      !input.blockingOtherModal &&
      input.tick !== this.suppressedDraftTick;
    const coopStripMode =
      hasPending && !input.isSoloRun && !input.isScorecardOpen;

    const sig = hasPending
      ? `${soloModalMode ? 'S' : 'C'}:${input.pendingDrafts}:${input.draftOffers.map((o) => `${o.cardId}-${o.currentLevel}`).join(',')}`
      : '';

    if (soloModalMode) {
      this.coopStripEl.hidden = true;
      if (sig !== this.lastDraftSignature) {
        this.lastDraftSignature = sig;
        this.soloTitleEl.textContent =
          input.pendingDrafts > 1
            ? `LEVEL UP (+${input.pendingDrafts} queued) · Choose Cyber-Mod [1 / 2 / 3]`
            : 'LEVEL UP · Choose Cyber-Mod [1 / 2 / 3]';
        renderDraftCards(
          this.soloButtons,
          input.draftOffers,
          input.weaponLevels,
          input.passiveLevels,
        );
      }
      if (!this.soloDialogEl.open) {
        this.callbacks.onWillOpenSoloModal();
        this.soloDialogEl.showModal();
      }
      return;
    }

    if (this.soloDialogEl.open) {
      this.soloDialogEl.close();
    }
    if (coopStripMode) {
      this.coopStripEl.hidden = false;
      if (sig !== this.lastDraftSignature) {
        this.lastDraftSignature = sig;
        this.coopHeaderEl.textContent =
          input.pendingDrafts > 1
            ? `CO-OP DRAFT (+${input.pendingDrafts} banked) · Press 1 / 2 / 3 while moving`
            : 'CO-OP DRAFT · Press 1 / 2 / 3 while moving (0 combat freeze)';
        renderDraftCards(
          this.coopButtons,
          input.draftOffers,
          input.weaponLevels,
          input.passiveLevels,
        );
      }
    } else {
      this.coopStripEl.hidden = true;
      this.lastDraftSignature = '';
    }
  }
}
