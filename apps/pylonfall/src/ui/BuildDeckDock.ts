import type { CanvasToolMode } from '../game/render/canvasInput.ts';
import {
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_WALL,
  PLACEABLE_BUILDING_IDS,
  STANDARD_CONFIG,
  TILE_DEFS,
  TILE_ORE,
  TILE_ORE_RICH,
  getTurretDef,
} from '../game/sim/config.ts';
import type { PlaceableBuildingId } from '../game/sim/config.ts';
import { PLACEABLE_ROLE_META, formatShotsPerSec } from '../game/sim/inspect.ts';
import {
  createButton,
  createEl,
  formatInt,
  hidePopoverSafe,
  installToolbarFocusFallback,
  isPopoverCurrentlyOpen,
  setAttrIfChanged,
  setDataIfChanged,
  setDisabledIfChanged,
  setTextIfChanged,
} from './domUtils.ts';
import type { HotbarSpecCard } from './HotbarSpecCard.ts';
import {
  createBuildingIconSvg,
  createToolIconSvg,
} from './icons.ts';

export function formatBlueprintSpecs(buildingId: PlaceableBuildingId): string {
  const def = BUILDING_DEFS[buildingId];
  if (buildingId === BUILDING_WALL) {
    return `HP ${formatInt(def.maxHp)} · Refund +${formatInt(def.refundCredits)} cr`;
  }
  if (buildingId === BUILDING_PYLON) {
    return `Relay ${def.relayRangeTiles}t · HP ${formatInt(def.maxHp)} · Refund +${formatInt(def.refundCredits)} cr`;
  }
  if (buildingId === BUILDING_EXTRACTOR) {
    return `+${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec} cr/s · Unlimited Ore · Needs Power`;
  }
  const turretDef = getTurretDef(buildingId);
  if (turretDef !== null) {
    const parts = [
      `DMG ${formatInt(turretDef.damage)}`,
      formatShotsPerSec(turretDef.fireIntervalTicks),
      `Rng ${turretDef.rangeTiles}t`,
    ];
    if (turretDef.armorPierce > 0) {
      parts.push(`AP ${formatInt(turretDef.armorPierce)}`);
    }
    if (turretDef.splashRadiusQ10 > 0) {
      parts.push(`Splash ${formatInt(turretDef.splashMaxTargets)}`);
    }
    if (turretDef.chainCount > 0) {
      parts.push(`Chain ${formatInt(turretDef.chainCount + 1)} Slow`);
    }
    return parts.join(' · ');
  }
  return `HP ${formatInt(def.maxHp)} · Refund +${formatInt(def.refundCredits)} cr`;
}

export interface BuildDeckUpdateInput {
  readonly activeTool: CanvasToolMode;
  readonly selectedBuildingId: PlaceableBuildingId;
  readonly effectiveCredits: number;
  readonly isSpectating: boolean;
}

export interface BuildDeckDockOptions {
  readonly hotbarCard: Pick<HotbarSpecCard, 'bindTrigger' | 'hide'>;
  readonly onSelectTool: (tool: CanvasToolMode) => void;
  readonly onSelectBuilding: (buildingId: PlaceableBuildingId) => void;
  readonly onCenterCamera: () => void;
}

export class BuildDeckDock {
  public readonly root: HTMLElement;
  public readonly controlsPopover: HTMLDivElement;
  public readonly unaffordableHintEl: HTMLSpanElement;

  private readonly options: BuildDeckDockOptions;
  private readonly blueprintStrip: HTMLDivElement;
  private readonly blueprintIconSlot: HTMLSpanElement;
  private readonly blueprintNameEl: HTMLSpanElement;
  private readonly blueprintCostEl: HTMLSpanElement;
  private readonly blueprintRoleEl: HTMLSpanElement;
  private readonly blueprintSpecsEl: HTMLSpanElement;
  private readonly blueprintSummaryEl: HTMLSpanElement;
  private readonly blueprintInspectBtn: HTMLButtonElement;
  private readonly buildingButtons: ReadonlyArray<{
    readonly id: PlaceableBuildingId;
    readonly cost: number;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly eraseToolBtn: HTMLButtonElement;
  private readonly centerBtn: HTMLButtonElement;
  private readonly controlsBtn: HTMLButtonElement;

  private prevTool: CanvasToolMode | null = null;
  private prevBuildingId: PlaceableBuildingId | null = null;
  private prevCredits = -1;
  private prevSpectating = false;

  public constructor(options: BuildDeckDockOptions) {
    this.options = options;

    this.unaffordableHintEl = createEl(
      'span',
      'pf-sr-only',
      'Insufficient credits to place now',
    );
    this.unaffordableHintEl.id = 'pf-unaffordable-hint';

    const hotbarDock = createEl('section', 'pf-panel pf-tactical-rail pf-hotbar-dock');
    hotbarDock.setAttribute('aria-label', 'Build deck');
    this.root = hotbarDock;

    // Selected Blueprint Spec Strip (surfaces cost, role, and compact specs on touch & desktop)
    const wallDef = BUILDING_DEFS[BUILDING_WALL];
    const blueprintStrip = createEl('div', 'pf-blueprint-strip');
    blueprintStrip.setAttribute('aria-label', 'Selected blueprint specs');
    blueprintStrip.dataset['touchCue'] = 'false';
    this.blueprintStrip = blueprintStrip;
    const blueprintIdentity = createEl('div', 'pf-blueprint-identity');
    this.blueprintIconSlot = createEl('span', 'pf-blueprint-icon');
    this.blueprintNameEl = createEl(
      'span',
      'pf-blueprint-name',
      `${wallDef.hotkey}: ${wallDef.label}`,
    );
    this.blueprintCostEl = createEl(
      'span',
      'pf-blueprint-cost',
      `${formatInt(wallDef.buildCost)} cr`,
    );
    this.blueprintRoleEl = createEl(
      'span',
      'pf-blueprint-role',
      PLACEABLE_ROLE_META[BUILDING_WALL].shortRole,
    );
    this.blueprintSpecsEl = createEl(
      'span',
      'pf-blueprint-specs',
      formatBlueprintSpecs(BUILDING_WALL),
    );
    blueprintIdentity.append(
      this.blueprintIconSlot,
      this.blueprintNameEl,
      this.blueprintCostEl,
      this.blueprintRoleEl,
      this.blueprintSpecsEl,
    );
    this.blueprintSummaryEl = createEl(
      'span',
      'pf-blueprint-summary',
      PLACEABLE_ROLE_META[BUILDING_WALL].summary,
    );
    this.blueprintInspectBtn = createButton(
      'Pan / Inspect',
      'pf-btn-sm pf-blueprint-inspect-btn',
      'Switch to 1-finger camera pan and tile inspection (Esc)',
    );
    this.blueprintInspectBtn.setAttribute('aria-pressed', 'false');
    blueprintStrip.append(
      blueprintIdentity,
      this.blueprintSummaryEl,
      this.blueprintInspectBtn,
    );

    const toolbar = createEl('div', 'pf-hotbar-toolbar');
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('focusgroup', 'toolbar wrap');
    toolbar.setAttribute('aria-label', 'Build structures and turrets');

    const infraSection = createEl('div', 'pf-hotbar-section');
    infraSection.dataset['category'] = 'infra';
    const infraHeader = createEl('span', 'pf-hotbar-group-label', 'INFRA');
    infraHeader.id = 'pf-group-infra';
    const infraGroup = createEl('div', 'pf-btn-group pf-hotbar-group');
    infraGroup.setAttribute('role', 'group');
    infraGroup.setAttribute('aria-labelledby', 'pf-group-infra');
    infraSection.append(infraHeader, infraGroup);

    const turretSection = createEl('div', 'pf-hotbar-section');
    turretSection.dataset['category'] = 'turrets';
    const turretHeader = createEl('span', 'pf-hotbar-group-label', 'TURRETS');
    turretHeader.id = 'pf-group-turrets';
    const turretGroup = createEl('div', 'pf-btn-group pf-hotbar-group');
    turretGroup.setAttribute('role', 'group');
    turretGroup.setAttribute('aria-labelledby', 'pf-group-turrets');
    turretSection.append(turretHeader, turretGroup);

    const buildingButtons: Array<{
      readonly id: PlaceableBuildingId;
      readonly cost: number;
      readonly btn: HTMLButtonElement;
    }> = [];
    const toolbarItems: HTMLButtonElement[] = [];

    for (let i = 0; i < PLACEABLE_BUILDING_IDS.length; i++) {
      const id = PLACEABLE_BUILDING_IDS[i];
      if (id === undefined) continue;
      const def = BUILDING_DEFS[id];
      const roleMeta = PLACEABLE_ROLE_META[id];
      const oreHint = def.requiresOreTile ? ' (place on ore or rich ore veins)' : '';
      const incomeHint = def.requiresOreTile
        ? ` · +${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`
        : def.incomePerSec > 0
          ? ` · +${def.incomePerSec}/s`
          : '';
      const rangeHint = def.relayRangeTiles > 0 ? ` · relay ${def.relayRangeTiles}` : '';
      const turretDef = getTurretDef(id);
      const turretHint =
        turretDef !== null
          ? ` · dmg ${turretDef.damage} · rng ${turretDef.rangeTiles}`
          : '';

      const btn = createEl('button', 'pf-btn pf-hotbar-btn');
      btn.type = 'button';
      btn.dataset['buildingId'] = String(id);
      btn.dataset['affordable'] = 'true';
      btn.title = `Place ${def.label} [Key ${def.hotkey}] — Cost ${def.buildCost}${incomeHint}${rangeHint}${turretHint}${oreHint}`;

      const topRow = createEl('span', 'pf-hotbar-top');
      topRow.append(
        createBuildingIconSvg(id, 18),
        createEl('span', 'pf-hotbar-label', `${def.hotkey}: ${def.label}`),
      );

      const metaRow = createEl('span', 'pf-hotbar-meta');
      metaRow.append(
        createEl('span', 'pf-hotbar-role', roleMeta.shortRole),
        createEl('span', 'pf-hotbar-cost', `${formatInt(def.buildCost)} cr`),
      );

      btn.append(topRow, metaRow);

      if (def.isTurret) {
        turretGroup.appendChild(btn);
      } else {
        infraGroup.appendChild(btn);
      }
      buildingButtons.push({ id, cost: def.buildCost, btn });
      toolbarItems.push(btn);
    }
    this.buildingButtons = buildingButtons;

    const toolSection = createEl('div', 'pf-hotbar-section');
    toolSection.dataset['category'] = 'tools';
    const toolHeader = createEl('span', 'pf-hotbar-group-label', 'TOOLS');
    toolHeader.id = 'pf-group-tools';
    const toolGroup = createEl('div', 'pf-btn-group pf-hotbar-group');
    toolGroup.setAttribute('role', 'group');
    toolGroup.setAttribute('aria-labelledby', 'pf-group-tools');
    toolSection.append(toolHeader, toolGroup);

    this.eraseToolBtn = createEl('button', 'pf-btn pf-hotbar-tool');
    this.eraseToolBtn.type = 'button';
    this.eraseToolBtn.dataset['toolKind'] = 'erase';
    this.eraseToolBtn.title = 'Left-drag or right-drag to remove buildings (50% refund)';
    const eraseTop = createEl('span', 'pf-hotbar-top');
    eraseTop.append(
      createToolIconSvg('erase', 15),
      createEl('span', 'pf-hotbar-label', 'Erase (X)'),
    );
    const eraseMeta = createEl('span', 'pf-hotbar-meta');
    eraseMeta.append(createEl('span', 'pf-hotbar-role', '50% refund'));
    this.eraseToolBtn.append(eraseTop, eraseMeta);

    this.centerBtn = createEl('button', 'pf-btn pf-hotbar-tool');
    this.centerBtn.type = 'button';
    this.centerBtn.dataset['toolKind'] = 'center';
    this.centerBtn.title = 'Center camera on Core while keeping current zoom (C)';
    const centerTop = createEl('span', 'pf-hotbar-top');
    centerTop.append(
      createToolIconSvg('center', 15),
      createEl('span', 'pf-hotbar-label', 'Center (C)'),
    );
    const centerMeta = createEl('span', 'pf-hotbar-meta');
    centerMeta.append(createEl('span', 'pf-hotbar-role', 'Focus Core'));
    this.centerBtn.append(centerTop, centerMeta);

    const controlsBtn = createEl('button', 'pf-btn pf-hotbar-tool pf-controls-trigger');
    controlsBtn.type = 'button';
    controlsBtn.dataset['toolKind'] = 'controls';
    controlsBtn.setAttribute('popovertarget', 'pf-controls-popover');
    controlsBtn.setAttribute('aria-controls', 'pf-controls-popover');
    controlsBtn.setAttribute('aria-expanded', 'false');
    controlsBtn.title = 'Keyboard & mouse controls';
    this.controlsBtn = controlsBtn;
    const controlsTop = createEl('span', 'pf-hotbar-top');
    controlsTop.append(createEl('span', 'pf-hotbar-label', '? Controls'));
    const controlsMeta = createEl('span', 'pf-hotbar-meta');
    controlsMeta.append(createEl('span', 'pf-hotbar-role', 'Shortcuts'));
    controlsBtn.append(controlsTop, controlsMeta);

    const controlsPopover = createEl('div', 'pf-panel pf-controls-popover');
    controlsPopover.id = 'pf-controls-popover';
    controlsPopover.setAttribute('popover', 'auto');
    controlsPopover.setAttribute('aria-label', 'Keyboard and mouse controls');
    this.controlsPopover = controlsPopover;

    const controlsTitle = createEl('h2', 'pf-controls-title', 'Controls');
    const controlsList = createEl('dl', 'pf-controls-list');
    const controlRows: ReadonlyArray<readonly [string, string]> = [
      ['WASD', 'Pan camera'],
      ['Canvas + Arrows', 'Move tile reticle'],
      ['Enter / Del', 'Place / erase at reticle'],
      ['Scroll / Pinch', 'Zoom at cursor'],
      ['1–8', 'Select structure'],
      ['LMB / Drag', 'Place / paint'],
      ['RMB / X', 'Erase (50% refund)'],
      ['Hover', 'Inspect tile or unit'],
      ['C', 'Center on Core'],
      ['Space', 'Pause / resume'],
      ['L', 'Field Guide'],
      ['M', 'Mute audio'],
      ['Esc', 'Close panel / disarm brush'],
      ['`', 'Developer tools'],
    ];
    for (let i = 0; i < controlRows.length; i++) {
      const pair = controlRows[i];
      if (pair === undefined) continue;
      const row = createEl('div', 'pf-controls-row');
      const dt = createEl('dt', 'pf-controls-key');
      const kbd = createEl('kbd', 'pf-kbd', pair[0]);
      kbd.setAttribute('translate', 'no');
      dt.appendChild(kbd);
      const dd = createEl('dd', 'pf-controls-desc', pair[1]);
      row.append(dt, dd);
      controlsList.appendChild(row);
    }
    const touchControlsNote = createEl(
      'p',
      'pf-touch-controls-note',
      'Touch: tap tile to build or erase · use Pan / Inspect for 1-finger drag & tile info · 2-finger pinch to zoom and pan.',
    );
    controlsPopover.append(controlsTitle, controlsList, touchControlsNote);

    toolGroup.append(this.eraseToolBtn, this.centerBtn, controlsBtn);
    toolbarItems.push(this.eraseToolBtn, this.centerBtn, controlsBtn);

    const sep1 = createEl('span', 'pf-divider');
    sep1.setAttribute('role', 'separator');
    sep1.setAttribute('aria-orientation', 'vertical');
    const sep2 = createEl('span', 'pf-divider');
    sep2.setAttribute('role', 'separator');
    sep2.setAttribute('aria-orientation', 'vertical');

    toolbar.append(infraSection, sep1, turretSection, sep2, toolSection);
    installToolbarFocusFallback(toolbar, toolbarItems);

    hotbarDock.append(blueprintStrip, toolbar);

    this.updateBlueprintStrip('place', BUILDING_WALL, STANDARD_CONFIG.startingCredits);
    this.bindEvents();
  }

  public isControlsPopoverOpen(): boolean {
    return isPopoverCurrentlyOpen(this.controlsPopover);
  }

  public hideControlsPopover(): void {
    hidePopoverSafe(this.controlsPopover);
  }

  public update(input: BuildDeckUpdateInput): void {
    if (
      input.activeTool === this.prevTool &&
      input.selectedBuildingId === this.prevBuildingId &&
      input.effectiveCredits === this.prevCredits &&
      input.isSpectating === this.prevSpectating
    ) {
      return;
    }

    this.prevTool = input.activeTool;
    this.prevBuildingId = input.selectedBuildingId;
    this.prevCredits = input.effectiveCredits;
    this.prevSpectating = input.isSpectating;

    for (let i = 0; i < this.buildingButtons.length; i++) {
      const entry = this.buildingButtons[i];
      if (entry === undefined) continue;
      const pressed =
        !input.isSpectating &&
        input.activeTool === 'place' &&
        input.selectedBuildingId === entry.id;
      const affordable = input.effectiveCredits >= entry.cost;
      setDisabledIfChanged(entry.btn, input.isSpectating);
      setAttrIfChanged(entry.btn, 'aria-pressed', pressed ? 'true' : 'false');
      setDataIfChanged(entry.btn, 'affordable', affordable ? 'true' : 'false');
      if (affordable) {
        if (entry.btn.hasAttribute('aria-describedby')) {
          entry.btn.removeAttribute('aria-describedby');
        }
      } else {
        setAttrIfChanged(entry.btn, 'aria-describedby', 'pf-unaffordable-hint');
      }
    }
    setDisabledIfChanged(this.eraseToolBtn, input.isSpectating);
    setAttrIfChanged(
      this.eraseToolBtn,
      'aria-pressed',
      !input.isSpectating && input.activeTool === 'remove' ? 'true' : 'false',
    );
    setDisabledIfChanged(this.blueprintInspectBtn, input.isSpectating);
    setAttrIfChanged(
      this.blueprintInspectBtn,
      'aria-pressed',
      input.isSpectating || input.activeTool === 'inspect' ? 'true' : 'false',
    );
    this.updateBlueprintStrip(
      input.isSpectating ? 'inspect' : input.activeTool,
      input.selectedBuildingId,
      input.effectiveCredits,
    );
  }

  public dispose(): void {
    this.hideControlsPopover();
  }

  private updateBlueprintStrip(
    activeTool: CanvasToolMode,
    selectedBuildingId: PlaceableBuildingId,
    credits: number,
  ): void {
    if (activeTool === 'inspect') {
      this.blueprintIconSlot.replaceChildren(createToolIconSvg('center', 16));
      setTextIfChanged(this.blueprintNameEl, 'Inspect Mode');
      setTextIfChanged(this.blueprintCostEl, 'Brush Disarmed');
      setDataIfChanged(this.blueprintCostEl, 'mode', 'tool');
      setDataIfChanged(this.blueprintCostEl, 'affordable', 'true');
      setTextIfChanged(this.blueprintRoleEl, '1-Finger Pan');
      setTextIfChanged(this.blueprintSpecsEl, 'Drag Pan · Keys 1–8 Build · X Erase');
      setTextIfChanged(
        this.blueprintSummaryEl,
        'Hover or tap any tile to inspect; drag with 1 finger to pan.',
      );
      return;
    }

    if (activeTool === 'remove') {
      this.blueprintIconSlot.replaceChildren(createToolIconSvg('erase', 16));
      setTextIfChanged(this.blueprintNameEl, 'Erase Tool (X)');
      setTextIfChanged(this.blueprintCostEl, '50% Refund');
      setDataIfChanged(this.blueprintCostEl, 'mode', 'tool');
      setDataIfChanged(this.blueprintCostEl, 'affordable', 'true');
      setTextIfChanged(this.blueprintRoleEl, 'Dismantle');
      setTextIfChanged(this.blueprintSpecsEl, 'Tap / Drag to Remove');
      setTextIfChanged(
        this.blueprintSummaryEl,
        'Dismantle structures to recover half their credit cost.',
      );
      return;
    }

    const def = BUILDING_DEFS[selectedBuildingId];
    const roleMeta = PLACEABLE_ROLE_META[selectedBuildingId];
    const affordable = credits >= def.buildCost;
    this.blueprintIconSlot.replaceChildren(createBuildingIconSvg(selectedBuildingId, 16));
    setTextIfChanged(this.blueprintNameEl, `${def.hotkey}: ${def.label}`);
    setTextIfChanged(
      this.blueprintCostEl,
      affordable ? `${formatInt(def.buildCost)} cr` : `Need ${formatInt(def.buildCost)} cr`,
    );
    setDataIfChanged(this.blueprintCostEl, 'mode', 'build');
    setDataIfChanged(this.blueprintCostEl, 'affordable', affordable ? 'true' : 'false');
    setTextIfChanged(this.blueprintRoleEl, roleMeta.shortRole);
    setTextIfChanged(this.blueprintSpecsEl, formatBlueprintSpecs(selectedBuildingId));
    setTextIfChanged(this.blueprintSummaryEl, roleMeta.summary);
  }

  private bindEvents(): void {
    this.controlsPopover.addEventListener('toggle', (event) => {
      const open =
        'newState' in event && typeof event.newState === 'string'
          ? event.newState === 'open'
          : isPopoverCurrentlyOpen(this.controlsPopover);
      setAttrIfChanged(this.controlsBtn, 'aria-expanded', open ? 'true' : 'false');
      if (open) {
        this.options.hotbarCard.hide();
      }
    });

    const onHotbarTouchCue = (isTouch: boolean): void => {
      setDataIfChanged(this.blueprintStrip, 'touchCue', isTouch ? 'true' : 'false');
    };
    this.blueprintInspectBtn.addEventListener('pointerdown', (event) => {
      onHotbarTouchCue(event.pointerType === 'touch');
    });
    this.blueprintInspectBtn.addEventListener('click', () => {
      if (this.prevTool === 'inspect') {
        this.options.onSelectTool('place');
      } else {
        this.options.onSelectTool('inspect');
      }
    });

    for (let i = 0; i < this.buildingButtons.length; i++) {
      const entry = this.buildingButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => this.options.onSelectBuilding(entry.id));
      this.options.hotbarCard.bindTrigger(
        entry.btn,
        { kind: 'building', buildingId: entry.id },
        onHotbarTouchCue,
      );
    }
    this.eraseToolBtn.addEventListener('click', () => this.options.onSelectTool('remove'));
    this.options.hotbarCard.bindTrigger(
      this.eraseToolBtn,
      { kind: 'tool', tool: 'erase' },
      onHotbarTouchCue,
    );
    this.centerBtn.addEventListener('click', () => this.options.onCenterCamera());
    this.options.hotbarCard.bindTrigger(
      this.centerBtn,
      { kind: 'tool', tool: 'center' },
      onHotbarTouchCue,
    );
    this.options.hotbarCard.bindTrigger(
      this.controlsBtn,
      { kind: 'tool', tool: 'controls' },
      onHotbarTouchCue,
    );
  }
}
