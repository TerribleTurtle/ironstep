import {
  PASSIVE_METADATA,
  WEAPON_COUNT,
  WEAPON_METADATA,
} from '../game/sim/config.ts';
import type { NullSwarmCrateRevealHud } from '../game/sim/config.ts';
import {
  bindDialogLightDismissFallback,
  createPassiveIconSvg,
  createWeaponIconSvg,
} from './hudHelpers.ts';

export interface CrateRevealViewCallbacks {
  readonly onWillOpen: () => void;
  readonly onClose: () => void;
}

/**
 * Supply Crate Evolution / Jackpot reveal view:
 * - Solo mode: native top-layer `<dialog class="ns-crate-dialog">`
 * - Co-op mode: non-blocking `<div class="ns-crate-banner">` status banner
 */
export class CrateRevealView {
  public readonly bannerEl: HTMLDivElement;
  public readonly dialogEl: HTMLDialogElement;

  private readonly callbacks: CrateRevealViewCallbacks;
  private readonly badgeEl: HTMLSpanElement;
  private readonly iconWrapEl: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly recipeEl: HTMLParagraphElement;
  private readonly detailEl: HTMLParagraphElement;
  private readonly continueBtn: HTMLButtonElement;
  private bannerTimerId: number | null = null;

  public constructor(callbacks: CrateRevealViewCallbacks) {
    this.callbacks = callbacks;

    const bannerEl = document.createElement('div');
    bannerEl.className = 'ns-crate-banner';
    bannerEl.setAttribute('role', 'status');
    bannerEl.hidden = true;
    this.bannerEl = bannerEl;

    const dialogEl = document.createElement('dialog');
    dialogEl.className = 'ns-crate-dialog';
    dialogEl.setAttribute('aria-labelledby', 'ns-crate-title');
    dialogEl.setAttribute('closedby', 'any');
    bindDialogLightDismissFallback(dialogEl);

    const badgeEl = document.createElement('span');
    badgeEl.className = 'ns-crate-badge';
    badgeEl.textContent = 'SUPPLY CRATE';

    const iconWrapEl = document.createElement('div');
    iconWrapEl.className = 'ns-crate-emblem';

    const titleEl = document.createElement('h2');
    titleEl.id = 'ns-crate-title';
    titleEl.className = 'ns-crate-title';
    titleEl.textContent = 'SUPPLY JACKPOT';

    const recipeEl = document.createElement('p');
    recipeEl.className = 'ns-crate-recipe';

    const detailEl = document.createElement('p');
    detailEl.className = 'ns-crate-detail';

    const formEl = document.createElement('form');
    formEl.method = 'dialog';
    formEl.className = 'ns-crate-actions';

    const continueBtn = document.createElement('button');
    continueBtn.type = 'submit';
    continueBtn.value = 'continue';
    continueBtn.className = 'ns-btn ns-btn-accent ns-crate-btn';
    continueBtn.textContent = 'Claim & Continue';
    continueBtn.autofocus = true;
    formEl.appendChild(continueBtn);

    dialogEl.append(
      badgeEl,
      iconWrapEl,
      titleEl,
      recipeEl,
      detailEl,
      formEl,
    );
    dialogEl.addEventListener('close', () => {
      dialogEl.returnValue = '';
      this.callbacks.onClose();
    });

    this.dialogEl = dialogEl;
    this.badgeEl = badgeEl;
    this.iconWrapEl = iconWrapEl;
    this.titleEl = titleEl;
    this.recipeEl = recipeEl;
    this.detailEl = detailEl;
    this.continueBtn = continueBtn;
  }

  public isOpen(): boolean {
    return this.dialogEl.open;
  }

  public open(reveal: NullSwarmCrateRevealHud, isCoop: boolean): void {
    const isEvo =
      reveal.evolvedWeaponId >= 0 &&
      reveal.evolvedWeaponId < WEAPON_METADATA.length;
    if (isCoop) {
      this.bannerEl.hidden = false;
      this.bannerEl.setAttribute('data-kind', isEvo ? 'evolution' : 'jackpot');
      this.bannerEl.textContent = `${reveal.headline} — ${reveal.detail}`;
      if (this.bannerTimerId !== null) {
        window.clearTimeout(this.bannerTimerId);
      }
      this.bannerTimerId = window.setTimeout(() => {
        this.bannerEl.hidden = true;
        this.bannerTimerId = null;
      }, 4000);
      return;
    }

    this.dialogEl.setAttribute('data-kind', isEvo ? 'evolution' : 'jackpot');
    this.badgeEl.textContent = isEvo
      ? '★ WEAPON EVOLUTION ★'
      : 'SUPPLY CRATE JACKPOT';
    const crateSvg = isEvo
      ? createWeaponIconSvg(reveal.evolvedWeaponId, 'ns-crate-svg')
      : reveal.upgradedCardId >= WEAPON_COUNT
        ? createPassiveIconSvg(
            reveal.upgradedCardId - WEAPON_COUNT,
            'ns-crate-svg',
          )
        : createWeaponIconSvg(
            reveal.upgradedCardId >= 0 ? reveal.upgradedCardId : 0,
            'ns-crate-svg',
          );
    this.iconWrapEl.replaceChildren(crateSvg);
    this.titleEl.textContent = reveal.headline;

    if (isEvo) {
      const meta = WEAPON_METADATA[reveal.evolvedWeaponId] ?? WEAPON_METADATA[0];
      const passiveMeta = PASSIVE_METADATA[meta.evolutionPassiveId];
      this.recipeEl.hidden = false;
      this.recipeEl.textContent =
        passiveMeta !== undefined
          ? `${meta.name} Lv6 + ${passiveMeta.name} -> ${meta.evolutionName}`
          : `${meta.name} Lv6 -> ${meta.evolutionName}`;
    } else {
      this.recipeEl.hidden = true;
      this.recipeEl.textContent = '';
    }
    this.detailEl.textContent = reveal.detail;

    if (!this.dialogEl.open) {
      this.callbacks.onWillOpen();
      this.dialogEl.returnValue = '';
      this.dialogEl.showModal();
      this.continueBtn.focus();
    }
  }

  public closeForMatchEnd(): void {
    if (this.dialogEl.open) {
      this.dialogEl.returnValue = 'reset';
      this.dialogEl.close();
    }
  }

  public reset(): void {
    if (this.bannerTimerId !== null) {
      window.clearTimeout(this.bannerTimerId);
      this.bannerTimerId = null;
    }
    this.bannerEl.hidden = true;
    this.closeForMatchEnd();
  }

  public dispose(): void {
    if (this.bannerTimerId !== null) {
      window.clearTimeout(this.bannerTimerId);
      this.bannerTimerId = null;
    }
  }
}
