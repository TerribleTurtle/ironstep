import {
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  TILE_DEFS,
  TILE_ORE,
  TILE_ORE_RICH,
  getTurretDef,
} from '../game/sim/config.ts';
import type { PlaceableBuildingId } from '../game/sim/config.ts';
import { PLACEABLE_ROLE_META, formatShotsPerSec } from '../game/sim/inspect.ts';
import {
  createEl,
  formatInt,
  renderStatCells,
  setDataIfChanged,
  setTextIfChanged,
} from './domUtils.ts';
import type { HudStatCell } from './domUtils.ts';
import { createBuildingIconSvg, createToolIconSvg } from './icons.ts';

const HOTBAR_CARD_SHOW_DELAY_MS = 120 as const;
const HOTBAR_CARD_HIDE_DELAY_MS = 130 as const;

export type HotbarHoverTarget =
  | { readonly kind: 'building'; readonly buildingId: PlaceableBuildingId }
  | { readonly kind: 'tool'; readonly tool: 'erase' | 'center' | 'controls' };

export interface HotbarSpecCardOptions {
  readonly getEffectiveCredits: () => number;
  readonly isBlocked: () => boolean;
}

export class HotbarSpecCard {
  public readonly root: HTMLDivElement;
  private readonly options: HotbarSpecCardOptions;
  private readonly catEl: HTMLSpanElement;
  private readonly keyEl: HTMLElement;
  private readonly iconEl: HTMLSpanElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly costEl: HTMLSpanElement;
  private readonly statsEl: HTMLDListElement;
  private readonly descEl: HTMLParagraphElement;

  private visible = false;
  private target: HotbarHoverTarget | null = null;
  private specKey = '';
  private showTimer: number | null = null;
  private hideTimer: number | null = null;
  private disposed = false;

  public constructor(options: HotbarSpecCardOptions) {
    this.options = options;

    this.root = createEl('div', 'pf-panel pf-hotbar-card');
    this.root.setAttribute('role', 'tooltip');
    this.root.dataset['visible'] = 'false';
    this.root.dataset['category'] = 'infra';

    const hcTop = createEl('div', 'pf-hotbar-card-top');
    this.catEl = createEl('span', 'pf-hotbar-card-cat', 'INFRA');
    this.keyEl = createEl('kbd', 'pf-kbd', 'Key 1');
    this.keyEl.setAttribute('translate', 'no');
    hcTop.append(this.catEl, this.keyEl);

    const hcHead = createEl('div', 'pf-hotbar-card-head');
    const hcIdent = createEl('div', 'pf-hotbar-card-ident');
    this.iconEl = createEl('span', 'pf-blueprint-icon');
    this.titleEl = createEl('h3', 'pf-hotbar-card-title', '');
    hcIdent.append(this.iconEl, this.titleEl);
    this.costEl = createEl('span', 'pf-blueprint-cost', '');
    hcHead.append(hcIdent, this.costEl);

    this.statsEl = createEl('dl', 'pf-hotbar-card-stats');
    this.descEl = createEl('p', 'pf-hotbar-card-desc', '');
    this.root.append(hcTop, hcHead, this.statsEl, this.descEl);

    this.root.addEventListener('pointerenter', () => {
      if (this.hideTimer !== null) {
        window.clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }
    });
    this.root.addEventListener('pointerleave', () => {
      this.scheduleHide();
    });
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public hide(): void {
    this.clearTimers();
    this.visible = false;
    this.target = null;
    setDataIfChanged(this.root, 'visible', 'false');
  }

  public refreshCredits(effectiveCredits: number): void {
    if (this.visible && this.target !== null) {
      this.renderContent(this.target, effectiveCredits);
    }
  }

  public bindTrigger(
    btn: HTMLButtonElement,
    target: HotbarHoverTarget,
    onPointerDownTouchChange?: (isTouch: boolean) => void,
  ): void {
    btn.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch') {
        this.hide();
        onPointerDownTouchChange?.(true);
      } else {
        onPointerDownTouchChange?.(false);
      }
    });
    btn.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      this.scheduleShow(btn, target, false);
    });
    btn.addEventListener('pointerleave', () => {
      this.scheduleHide();
    });
    btn.addEventListener('focus', () => {
      if (btn.matches(':focus-visible')) {
        this.scheduleShow(btn, target, true);
      }
    });
    btn.addEventListener('blur', () => {
      this.scheduleHide();
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.target = null;
  }

  private clearTimers(): void {
    if (this.showTimer !== null) {
      window.clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private scheduleShow(
    anchor: HTMLButtonElement,
    target: HotbarHoverTarget,
    immediate: boolean,
  ): void {
    if (this.disposed || this.options.isBlocked()) return;
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    const openNow = (): void => {
      this.showTimer = null;
      if (this.disposed || this.options.isBlocked()) return;
      this.target = target;
      this.renderContent(target, this.options.getEffectiveCredits());
      this.positionCard(anchor);
      this.visible = true;
      setDataIfChanged(this.root, 'visible', 'true');
    };
    // 0ms swap when card is already open (adjacent button hover) or on keyboard focus
    if (immediate || this.visible) {
      if (this.showTimer !== null) {
        window.clearTimeout(this.showTimer);
        this.showTimer = null;
      }
      openNow();
      return;
    }
    if (this.showTimer !== null) {
      window.clearTimeout(this.showTimer);
    }
    this.showTimer = window.setTimeout(openNow, HOTBAR_CARD_SHOW_DELAY_MS);
  }

  private scheduleHide(): void {
    if (this.showTimer !== null) {
      window.clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    if (!this.visible) return;
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
    }
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      this.hide();
    }, HOTBAR_CARD_HIDE_DELAY_MS);
  }

  private positionCard(anchor: HTMLButtonElement): void {
    const anchorRect = anchor.getBoundingClientRect();
    const cardW = this.root.offsetWidth || 312;
    const cardH = this.root.offsetHeight || 168;
    const margin = 12;
    const rawLeft = anchorRect.left + anchorRect.width * 0.5 - cardW * 0.5;
    const left = Math.round(
      Math.max(margin, Math.min(window.innerWidth - cardW - margin, rawLeft)),
    );
    const top = Math.round(Math.max(margin, anchorRect.top - cardH - 10));
    this.root.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  private renderContent(target: HotbarHoverTarget, credits: number): void {
    const affordableKey =
      target.kind === 'building'
        ? credits >= BUILDING_DEFS[target.buildingId].buildCost
          ? '1'
          : '0'
        : 't';
    const nextKey =
      target.kind === 'building'
        ? `b:${target.buildingId}:${affordableKey}`
        : `t:${target.tool}`;
    if (nextKey === this.specKey) {
      return;
    }
    this.specKey = nextKey;

    const stats: HudStatCell[] = [];

    if (target.kind === 'building') {
      const id = target.buildingId;
      const def = BUILDING_DEFS[id];
      const roleMeta = PLACEABLE_ROLE_META[id];
      const affordable = credits >= def.buildCost;
      const category = def.isTurret ? 'turrets' : 'infra';

      setDataIfChanged(this.root, 'category', category);
      setTextIfChanged(this.catEl, def.isTurret ? 'TURRETS' : 'INFRA');
      setTextIfChanged(this.keyEl, `Key ${def.hotkey}`);
      this.iconEl.replaceChildren(createBuildingIconSvg(id, 22));
      setTextIfChanged(this.titleEl, def.label);
      setTextIfChanged(
        this.costEl,
        affordable ? `${formatInt(def.buildCost)} cr` : `Need ${formatInt(def.buildCost)} cr`,
      );
      setDataIfChanged(this.costEl, 'mode', 'build');
      setDataIfChanged(this.costEl, 'affordable', affordable ? 'true' : 'false');

      const turretDef = getTurretDef(id);
      if (turretDef !== null) {
        stats.push(
          { label: 'Damage', value: formatInt(turretDef.damage), tone: 'accent' },
          { label: 'Fire Rate', value: formatShotsPerSec(turretDef.fireIntervalTicks) },
          { label: 'Range', value: `${turretDef.rangeTiles} tiles` },
        );
        if (turretDef.armorPierce > 0) {
          stats.push({
            label: 'Armor Pierce',
            value: formatInt(turretDef.armorPierce),
            tone: 'ok',
          });
        } else if (turretDef.splashRadiusQ10 > 0) {
          stats.push({
            label: 'Splash Cap',
            value: `${formatInt(turretDef.splashMaxTargets)} foes`,
            tone: 'warn',
          });
        } else if (turretDef.chainCount > 0) {
          stats.push({
            label: 'Arc Chain',
            value: `${formatInt(turretDef.chainCount + 1)} + Slow`,
            tone: 'accent',
          });
        } else {
          stats.push({
            label: 'HP / Refund',
            value: `${formatInt(def.maxHp)} / +${formatInt(def.refundCredits)}`,
          });
        }
      } else if (id === BUILDING_PYLON) {
        stats.push(
          { label: 'Relay Link', value: `${def.relayRangeTiles} tiles`, tone: 'accent' },
          { label: 'Integrity', value: `${formatInt(def.maxHp)} HP` },
          { label: 'Refund', value: `+${formatInt(def.refundCredits)} cr` },
          { label: 'Grid Role', value: 'Extends Power', tone: 'ok' },
        );
      } else if (id === BUILDING_EXTRACTOR) {
        stats.push(
          {
            label: 'Ore Yield',
            value: `+${TILE_DEFS[TILE_ORE].extractorIncomePerSec} / +${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`,
            tone: 'ok',
          },
          { label: 'Integrity', value: `${formatInt(def.maxHp)} HP` },
          { label: 'Placement', value: 'Ore Vein', tone: 'warn' },
          { label: 'Power', value: 'Needs Grid', tone: 'accent' },
        );
      } else {
        stats.push(
          { label: 'Integrity', value: `${formatInt(def.maxHp)} HP`, tone: 'ok' },
          { label: 'Refund', value: `+${formatInt(def.refundCredits)} cr` },
          { label: 'Power', value: 'None' },
          { label: 'Role', value: roleMeta.shortRole },
        );
      }
      setTextIfChanged(this.descEl, roleMeta.summary);
    } else if (target.tool === 'erase') {
      setDataIfChanged(this.root, 'category', 'erase');
      setTextIfChanged(this.catEl, 'TOOLS · DISMANTLE');
      setTextIfChanged(this.keyEl, 'Key X / RMB');
      this.iconEl.replaceChildren(createToolIconSvg('erase', 20));
      setTextIfChanged(this.titleEl, 'Erase Structure');
      setTextIfChanged(this.costEl, '50% Refund');
      setDataIfChanged(this.costEl, 'mode', 'tool');
      setDataIfChanged(this.costEl, 'affordable', 'true');
      stats.push(
        { label: 'Action', value: 'Dismantle', tone: 'danger' },
        { label: 'Refund', value: '50% Cost', tone: 'ok' },
      );
      setTextIfChanged(
        this.descEl,
        'Click or drag to dismantle buildings and recover half their credit cost. Right-click works from any tool.',
      );
    } else if (target.tool === 'center') {
      setDataIfChanged(this.root, 'category', 'tools');
      setTextIfChanged(this.catEl, 'TOOLS · CAMERA');
      setTextIfChanged(this.keyEl, 'Key C');
      this.iconEl.replaceChildren(createToolIconSvg('center', 20));
      setTextIfChanged(this.titleEl, 'Center on Core');
      setTextIfChanged(this.costEl, 'Keeps Zoom');
      setDataIfChanged(this.costEl, 'mode', 'tool');
      setDataIfChanged(this.costEl, 'affordable', 'true');
      stats.push(
        { label: 'Target', value: 'Core HQ', tone: 'accent' },
        { label: 'Zoom Level', value: 'Preserved', tone: 'ok' },
      );
      setTextIfChanged(
        this.descEl,
        'Pans the camera back to the Core inside the HUD-safe arena while preserving your current zoom level.',
      );
    } else {
      setDataIfChanged(this.root, 'category', 'tools');
      setTextIfChanged(this.catEl, 'TOOLS · REFERENCE');
      setTextIfChanged(this.keyEl, 'Click / Enter');
      this.iconEl.replaceChildren(createToolIconSvg('legend', 20));
      setTextIfChanged(this.titleEl, 'Controls & Shortcuts');
      setTextIfChanged(this.costEl, 'Popover');
      setDataIfChanged(this.costEl, 'mode', 'tool');
      setDataIfChanged(this.costEl, 'affordable', 'true');
      stats.push(
        { label: 'Camera', value: 'WASD + Scroll' },
        { label: 'Reticle', value: 'Canvas + Arrows' },
      );
      setTextIfChanged(
        this.descEl,
        'Opens the full keyboard, mouse, and touch shortcut reference popover.',
      );
    }

    renderStatCells(this.statsEl, stats);
  }
}
