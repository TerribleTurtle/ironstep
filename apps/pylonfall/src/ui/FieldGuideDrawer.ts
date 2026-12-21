import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  MATCH_CONFIG,
  PLACEABLE_BUILDING_IDS,
  SIM_TICK_HZ,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  UNIT_DEFS,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  WAVE_SPAWN_BURSTS,
} from '../game/sim/config.ts';
import { formatMatchClock } from '../game/sim/hudFormat.ts';
import {
  createButton,
  createEl,
  formatInt,
  formatSpawnFrontDisplayName,
  restoreFocusSafe,
} from './domUtils.ts';
import {
  createBuildingIconSvg,
  createEnemyIconSvg,
  createTileIconSvg,
} from './icons.ts';

const GUIDE_SCALE = {
  pctDen: 100,
  tenthsScale: 10,
} as const;

function formatCompactTenths(tenths: number): string {
  const whole = Math.trunc(tenths / GUIDE_SCALE.tenthsScale);
  const frac = Math.abs(tenths % GUIDE_SCALE.tenthsScale);
  return frac === 0 ? String(whole) : `${whole}.${frac}`;
}

function formatQ10Multiplier(scaleQ10: number): string {
  const tenths = Math.trunc(
    (scaleQ10 * GUIDE_SCALE.tenthsScale + (Q10_SCALE >> 1)) / Q10_SCALE,
  );
  return `${formatCompactTenths(tenths)}x`;
}

function q10ToPct(scaleQ10: number): number {
  return Math.trunc((scaleQ10 * GUIDE_SCALE.pctDen + (Q10_SCALE >> 1)) / Q10_SCALE);
}

function computeRichOreBonusPct(): number {
  const baseYield = TILE_DEFS[TILE_ORE].extractorIncomePerSec;
  const richYield = TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec;
  if (baseYield <= 0 || richYield <= baseYield) {
    return 0;
  }
  return Math.trunc(
    ((richYield - baseYield) * GUIDE_SCALE.pctDen + Math.trunc(baseYield / 2)) /
      baseYield,
  );
}

function formatBackupCapacitorRange(): string {
  let minTicks = Number.POSITIVE_INFINITY;
  let maxTicks = 0;
  for (let i = 0; i < PLACEABLE_BUILDING_IDS.length; i++) {
    const id = PLACEABLE_BUILDING_IDS[i];
    if (id === undefined) continue;
    const ticks = BUILDING_DEFS[id].capacitorTicks;
    if (ticks > 0) {
      if (ticks < minTicks) minTicks = ticks;
      if (ticks > maxTicks) maxTicks = ticks;
    }
  }
  if (!Number.isFinite(minTicks) || maxTicks <= 0) {
    return '0s';
  }
  const toLabel = (ticks: number): string => {
    const tenths = Math.trunc(
      (ticks * GUIDE_SCALE.tenthsScale + Math.trunc(SIM_TICK_HZ / 2)) / SIM_TICK_HZ,
    );
    return formatCompactTenths(tenths);
  };
  const minLabel = toLabel(minTicks);
  const maxLabel = toLabel(maxTicks);
  return minLabel === maxLabel ? `${minLabel}s` : `${minLabel}–${maxLabel}s`;
}

export interface FieldGuideDrawerOptions {
  readonly toggleBtn: HTMLButtonElement;
  readonly onBeforeOpen?: () => void;
  readonly onOpenChange?: (open: boolean) => void;
}

export class FieldGuideDrawer {
  public readonly root: HTMLElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly pausePill: HTMLSpanElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly onBeforeOpen: (() => void) | undefined;
  private readonly onOpenChange: ((open: boolean) => void) | undefined;
  private open = false;
  private returnFocusEl: HTMLElement | null = null;

  public constructor(options: FieldGuideDrawerOptions) {
    this.toggleBtn = options.toggleBtn;
    this.onBeforeOpen = options.onBeforeOpen;
    this.onOpenChange = options.onOpenChange;

    this.root = createEl('aside', 'pf-panel pf-tactical-rail pf-legend-drawer');
    this.root.id = 'pf-legend-drawer';
    this.root.dataset['open'] = 'false';
    this.root.setAttribute('aria-label', 'Field guide and map legend');

    const legendHeader = createEl('div', 'pf-legend-header');
    const legendHeadingWrap = createEl('div', 'pf-legend-heading-wrap');
    const legendHeading = createEl('h2', 'pf-legend-title', 'Field Guide & Legend');
    this.pausePill = createEl('span', 'pf-pill pf-legend-pause-pill', 'Paused while reading');
    this.pausePill.dataset['state'] = 'paused';
    this.pausePill.hidden = true;
    legendHeadingWrap.append(legendHeading, this.pausePill);
    this.closeBtn = createButton('Close', 'pf-btn-sm', 'Close field guide (L or Esc)');
    legendHeader.append(legendHeadingWrap, this.closeBtn);

    const buildLegendRow = (
      icon: SVGSVGElement,
      name: string,
      badge: string,
      detail: string,
    ): HTMLDivElement => {
      const row = createEl('div', 'pf-legend-row');
      const iconWrap = createEl('span', 'pf-legend-icon');
      iconWrap.appendChild(icon);
      const body = createEl('div', 'pf-legend-body');
      const top = createEl('div', 'pf-legend-row-head');
      top.append(
        createEl('span', 'pf-legend-name', name),
        createEl('span', 'pf-legend-badge', badge),
      );
      body.append(top, createEl('p', 'pf-legend-detail', detail));
      row.append(iconWrap, body);
      return row;
    };

    const pylonKey = BUILDING_DEFS[BUILDING_PYLON].hotkey;
    const extractorKey = BUILDING_DEFS[BUILDING_EXTRACTOR].hotkey;
    const gatlingKey = BUILDING_DEFS[BUILDING_TURRET_GATLING].hotkey;
    const mortarKey = BUILDING_DEFS[BUILDING_TURRET_MORTAR].hotkey;
    const laserKey = BUILDING_DEFS[BUILDING_TURRET_LASER].hotkey;
    const richOreBonusPct = computeRichOreBonusPct();
    const roughSpeedPct = q10ToPct(TILE_DEFS[TILE_ROUGH].moveSpeedScaleQ10);
    const telegraphLeadSec = Math.trunc(TELEGRAPH_CONFIG.leadTicks / SIM_TICK_HZ);
    const firstBurst = WAVE_SPAWN_BURSTS[0];
    const openingFrontLabel =
      firstBurst !== undefined ? formatSpawnFrontDisplayName(firstBurst.front) : 'North';
    const matchDurationLabel = formatMatchClock(MATCH_CONFIG.durationTicks);
    const backupBatteryRange = formatBackupCapacitorRange();

    const terrainSec = createEl('div', 'pf-legend-section');
    terrainSec.append(
      createEl('h3', 'pf-legend-section-title', 'Resource Nodes & Terrain'),
      buildLegendRow(
        createTileIconSvg(TILE_ORE, 20),
        'Ore Vein',
        `Unlimited · +${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/s`,
        `Starter veins near Core. Never deplete; place a powered Extractor (${extractorKey}).`,
      ),
      buildLegendRow(
        createTileIconSvg(TILE_ORE_RICH, 20),
        'Rich Ore Vein',
        `Unlimited · +${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`,
        `Outer crystal veins (+${richOreBonusPct}% yield). Chain Relay Pylons (${pylonKey}) to harvest.`,
      ),
      buildLegendRow(
        createTileIconSvg(TILE_ROUGH, 20),
        'Rough Ground',
        `${roughSpeedPct}% Enemy Speed`,
        'Slows enemies naturally across chokes. Stacks with Arc turrets.',
      ),
      buildLegendRow(
        createTileIconSvg(TILE_CLIFF, 20),
        'Canyon Cliff',
        'Impassable',
        'Solid canyon walls that funnel enemy waves into choke lanes.',
      ),
      buildLegendRow(
        createTileIconSvg(TILE_PORTAL, 20),
        'Spawn Portal',
        `${telegraphLeadSec}s Warning`,
        `Wave rift. Previews the opening ${openingFrontLabel} lane early and pulses crimson ${telegraphLeadSec}s before each burst.`,
      ),
      buildLegendRow(
        createBuildingIconSvg(BUILDING_CORE, 20),
        'Core HQ',
        `${BUILDING_DEFS[BUILDING_CORE].relayRangeTiles}-Tile Power`,
        `Central power origin (${formatInt(BUILDING_DEFS[BUILDING_CORE].maxHp)} HP). Hold for ${matchDurationLabel} to win.`,
      ),
    );

    const enemiesSec = createEl('div', 'pf-legend-section');
    const swarmerDef = UNIT_DEFS[UNIT_KIND_SWARMER];
    const breakerDef = UNIT_DEFS[UNIT_KIND_BREAKER];
    const runnerDef = UNIT_DEFS[UNIT_KIND_RUNNER];
    const breakerWallMult = formatQ10Multiplier(breakerDef.wallDamageScaleQ10);
    enemiesSec.append(
      createEl('h3', 'pf-legend-section-title', 'Enemies & Best Counters'),
      buildLegendRow(
        createEnemyIconSvg(UNIT_KIND_SWARMER, 20),
        swarmerDef.label,
        `${swarmerDef.maxHp} HP · ${swarmerDef.armor} Armor`,
        `Mass swarm floods. Counter with Gatling (${gatlingKey}) or Mortar (${mortarKey}).`,
      ),
      buildLegendRow(
        createEnemyIconSvg(UNIT_KIND_BREAKER, 20),
        breakerDef.label,
        `${breakerDef.maxHp} HP · ${breakerDef.armor} Armor`,
        `Deals ${breakerWallMult} wall damage; shrugs off Mortar/Gatling. Counter with Laser (${laserKey}).`,
      ),
      buildLegendRow(
        createEnemyIconSvg(UNIT_KIND_RUNNER, 20),
        runnerDef.label,
        `${runnerDef.maxHp} HP · Fast Flanker`,
        'Prioritizes powered Relay Pylons to cut your grid. Guard pylons with Gatling/Pulse.',
      ),
    );

    const powerSec = createEl('div', 'pf-legend-section');
    const powerList = createEl('div', 'pf-legend-power-grid');
    const addPowerChip = (tone: string, title: string, desc: string): void => {
      const chip = createEl('div', 'pf-legend-power-item');
      chip.dataset['tone'] = tone;
      chip.append(
        createEl('span', 'pf-legend-power-dot'),
        createEl('strong', undefined, title),
        createEl('span', 'pf-legend-power-desc', desc),
      );
      powerList.appendChild(chip);
    };
    addPowerChip('ok', 'Powered', 'Cyan link active');
    addPowerChip('warn', 'Draining', `${backupBatteryRange} backup battery`);
    addPowerChip('danger', 'Unpowered', `Link a Pylon (${pylonKey})`);
    powerSec.append(
      createEl('h3', 'pf-legend-section-title', 'Power Grid States'),
      powerList,
    );

    const legendGrid = createEl('div', 'pf-legend-grid');
    const legendLeftCol = createEl('div', 'pf-legend-col');
    legendLeftCol.appendChild(terrainSec);
    const legendRightCol = createEl('div', 'pf-legend-col');
    legendRightCol.append(enemiesSec, powerSec);
    legendGrid.append(legendLeftCol, legendRightCol);

    this.root.append(legendHeader, legendGrid);

    this.closeBtn.addEventListener('click', () => this.setOpen(false));
  }

  public isOpen(): boolean {
    return this.open;
  }

  public setOpen(open: boolean): void {
    if (this.open === open) {
      return;
    }
    if (open) {
      this.returnFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.open = true;
      this.root.dataset['open'] = 'true';
      this.toggleBtn.setAttribute('aria-expanded', 'true');
      this.onBeforeOpen?.();
      this.onOpenChange?.(true);
      this.closeBtn.focus({ preventScroll: true });
      return;
    }

    this.open = false;
    this.root.dataset['open'] = 'false';
    this.toggleBtn.setAttribute('aria-expanded', 'false');
    this.onOpenChange?.(false);

    const returnTarget = this.returnFocusEl;
    this.returnFocusEl = null;
    restoreFocusSafe(returnTarget, this.root);
  }

  public toggle(): void {
    this.setOpen(!this.open);
  }

  public setPausedIndicator(visible: boolean): void {
    const shouldHide = !(this.open && visible);
    if (this.pausePill.hidden !== shouldHide) {
      this.pausePill.hidden = shouldHide;
    }
  }

  public dispose(): void {
    this.returnFocusEl = null;
  }
}
