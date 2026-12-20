import type { WorkerTelemetry } from '../engine/runtime/workerRuntime.ts';
import type { RoomClientState } from '../game/net/roomClient.ts';
import type { HudSafeInsets } from '../game/render/camera.ts';
import type {
  PaintToolMode,
  PlacementFeedbackState,
} from '../game/render/pixiRenderer.ts';
import { JUICE_THEME } from '../game/render/theme.ts';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  PLACEABLE_BUILDING_IDS,
  PRESET_DEFS,
  PRESET_DISPLAY_ORDER,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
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
  WAVE_PHASE_COUNT,
  WAVE_SPAWN_BURSTS,
  formatMatchClock,
  formatWaveBurstForecast,
  getTurretDef,
  getWavePhaseById,
  isWaveBurstTelegraphed,
} from '../game/sim/config.ts';
import type { MatchStatus, PlaceableBuildingId, PresetId } from '../game/sim/config.ts';
import { PLACEABLE_ROLE_META } from '../game/sim/inspect.ts';
import type { TileInspection } from '../game/sim/inspect.ts';
import {
  createBuildingIconSvg,
  createEnemyIconSvg,
  createTileIconSvg,
  createToolIconSvg,
} from './icons.ts';

const HUD_CONFIG = {
  spawnBatchSmall: 1000,
  spawnBatchMedium: 5000,
  spawnBatchLarge: 10000,
  rewindRetryOffsetTicks: MATCH_CONFIG.rewindRetryOffsetTicks,
  progressScalePct: 100,
  coreCriticalPct: 35,
} as const;

export interface DevHudCallbacks {
  readonly onTogglePause: () => void;
  readonly onToggleMute: () => void;
  readonly onToggleShake: () => void;
  readonly onStepOnce: () => void;
  readonly onSelectPreset: (presetId: number) => void;
  readonly onResetMap: () => void;
  readonly onRestartMatch: () => void;
  readonly onNewSeedMatch: () => void;
  readonly onRewindRetry: (targetTick: number) => void;
  readonly onSpawnUnits: (count: number) => void;
  readonly onClearUnits: () => void;
  readonly onSelectTool: (tool: PaintToolMode) => void;
  readonly onSelectBuilding: (buildingId: PlaceableBuildingId) => void;
  readonly onCenterCamera: () => void;
  readonly onSeekTick: (targetTick: number) => void;
  readonly onBranchAtTick: (targetTick: number) => void;
  readonly onJumpLive: () => void;
  readonly onContinueSandbox?: () => void;
  readonly onJoinCoopRoom?: (roomId: string) => void;
  readonly onLeaveCoopRoom?: () => void;
  readonly onApproveCoopRewind?: () => void;
  readonly onExportBugBundle?: () => void;
  readonly onExportReplay?: () => void;
  readonly onImportReplayBytes?: (bytes: Uint8Array) => void;
}

export interface DevHudSnapshot {
  readonly fps: number;
  readonly backendName: string;
  readonly presetId: number;
  readonly maxUnits: number;
  readonly seed: number;
  readonly activeTool: PaintToolMode;
  readonly selectedBuildingId: PlaceableBuildingId;
  readonly credits: number;
  readonly incomePerSec: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly poweredBuildings: number;
  readonly drainingBuildings: number;
  readonly unpoweredBuildings: number;
  readonly buildingsDestroyed: number;
  readonly wallsBuilt: number;
  readonly wallsDestroyed: number;
  readonly peakIncomePerSec: number;
  readonly coreDamageTaken: number;
  readonly pylonsLost: number;
  readonly totalKilled: number;
  readonly wave: number;
  readonly waveCount: number;
  readonly matchStatus: MatchStatus;
  readonly matchEndTick: number;
  readonly matchDurationTicks: number;
  readonly nextWaveTick: number;
  readonly nextBurstTick: number;
  readonly nextBurstIndex: number;
  readonly muted: boolean;
  readonly shakeEnabled: boolean;
  readonly rootHash: number;
  readonly telemetry: WorkerTelemetry | null;
  readonly coopState?: RoomClientState;
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className !== undefined) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function setTextIfChanged(el: HTMLElement, next: string): void {
  if (el.textContent !== next) {
    el.textContent = next;
  }
}

function setAttrIfChanged(el: Element, name: string, next: string): void {
  if (el.getAttribute(name) !== next) {
    el.setAttribute(name, next);
  }
}

function setDataIfChanged(el: HTMLElement, key: string, next: string): void {
  if (el.dataset[key] !== next) {
    el.dataset[key] = next;
  }
}

function createMetric(label: string): { root: HTMLSpanElement; value: HTMLSpanElement } {
  const root = createEl('span', 'pf-metric');
  const labelEl = createEl('span', 'pf-metric-label', label);
  const value = createEl('span', 'pf-metric-value', '—');
  root.append(labelEl, value);
  return { root, value };
}

function createButton(
  label: string,
  extraClass?: string,
  title?: string,
): HTMLButtonElement {
  const btn = createEl(
    'button',
    extraClass !== undefined ? `pf-btn ${extraClass}` : 'pf-btn',
    label,
  );
  btn.type = 'button';
  if (title !== undefined) {
    btn.title = title;
  }
  return btn;
}

function createStatPair(label: string): {
  readonly row: HTMLDivElement;
  readonly value: HTMLElement;
} {
  const row = createEl('div', 'pf-match-stat');
  const dt = createEl('dt', 'pf-match-stat-label', label);
  const dd = createEl('dd', 'pf-match-stat-value', '—');
  row.append(dt, dd);
  return { row, value: dd };
}

/**
 * Install a minimal roving-tabindex fallback on a `role="toolbar"` container
 * ONLY when native `focusgroup` is unavailable.
 */
function installToolbarFocusFallback(
  toolbar: HTMLElement,
  items: readonly HTMLButtonElement[],
): void {
  if ('focusGroup' in HTMLElement.prototype || items.length === 0) {
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item !== undefined) {
      item.tabIndex = i === 0 ? 0 : -1;
    }
  }
  toolbar.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !items.includes(target)) {
      return;
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item !== undefined) {
        item.tabIndex = item === target ? 0 : -1;
      }
    }
  });
  toolbar.addEventListener('keydown', (event) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLButtonElement)) return;
    const currentIdx = items.indexOf(active);
    if (currentIdx === -1) return;

    const rtl = getComputedStyle(toolbar).direction === 'rtl';
    let nextIdx = -1;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + (rtl ? -1 : 1) + items.length) % items.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx + (rtl ? 1 : -1) + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = items.length - 1;
    }
    if (nextIdx === -1) return;

    event.preventDefault();
    const nextItem = items[nextIdx];
    if (nextItem !== undefined) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item !== undefined) {
          item.tabIndex = i === nextIdx ? 0 : -1;
        }
      }
      nextItem.focus();
    }
  });
}

/**
 * Accessible Pylon Fall gameplay HUD + toggleable Developer Telemetry drawer:
 * - Compact top match bar (wave phase, live 5:00 timer & countdown, credits, core, power, kills, units)
 * - Toggleable Dev drawer (FPS, sim-ms, tick, branch, walls, hash, sandbox spawners, rewind scrubber)
 * - Accessible bottom Build Hotbar (`role="toolbar"` with infrastructure, turret, and tool groups)
 * - Native `<dialog>` Victory / Defeat modal overlay with Play Again, Rewind 15s & Retry, and Continue Sandbox
 */
export class DevHud {
  private readonly hostElement: HTMLElement;
  private readonly callbacks: DevHudCallbacks;
  private readonly layer: HTMLDivElement;
  private readonly topBar: HTMLElement;
  private readonly hotbarDock: HTMLElement;

  private readonly backendPill: HTMLSpanElement;
  private readonly statePill: HTMLSpanElement;
  private readonly waveBadge: HTMLSpanElement;
  private readonly waveTimerVal: HTMLSpanElement;
  private readonly waveCountdownVal: HTMLSpanElement;
  private readonly waveProgressFill: HTMLDivElement;
  private readonly placementBadge: HTMLDivElement;
  private readonly relayAlertBanner: HTMLDivElement;
  private readonly errorBanner: HTMLDivElement;

  private readonly muteBtn: HTMLButtonElement;
  private readonly shakeBtn: HTMLButtonElement;
  private readonly legendToggleBtn: HTMLButtonElement;
  private readonly devToggleBtn: HTMLButtonElement;
  private readonly topApproveRewindBtn: HTMLButtonElement;
  private readonly devDrawer: HTMLElement;
  private readonly legendDrawer: HTMLElement;
  private readonly legendCloseBtn: HTMLButtonElement;

  private readonly inspectorCard: HTMLElement;
  private readonly inspectorIconSlot: HTMLSpanElement;
  private readonly inspectorTitle: HTMLHeadingElement;
  private readonly inspectorCoords: HTMLSpanElement;
  private readonly inspectorStatus: HTMLSpanElement;
  private readonly inspectorSubtitle: HTMLParagraphElement;
  private readonly inspectorHpWrap: HTMLDivElement;
  private readonly inspectorHpText: HTMLSpanElement;
  private readonly inspectorHpFill: HTMLDivElement;
  private readonly inspectorResourceNote: HTMLDivElement;
  private readonly inspectorStats: HTMLDListElement;
  private readonly inspectorDesc: HTMLParagraphElement;

  private readonly fpsVal: HTMLSpanElement;
  private readonly simMsVal: HTMLSpanElement;
  private readonly tickVal: HTMLSpanElement;
  private readonly branchVal: HTMLSpanElement;
  private readonly unitsVal: HTMLSpanElement;
  private readonly creditsVal: HTMLSpanElement;
  private readonly powerVal: HTMLSpanElement;
  private readonly coreVal: HTMLSpanElement;
  private readonly wallsVal: HTMLSpanElement;
  private readonly killsVal: HTMLSpanElement;
  private readonly hashVal: HTMLSpanElement;

  private readonly pauseBtn: HTMLButtonElement;
  private readonly stepBtn: HTMLButtonElement;
  private readonly presetButtons: ReadonlyArray<{
    readonly id: PresetId;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly resetBtn: HTMLButtonElement;
  private readonly spawn1kBtn: HTMLButtonElement;
  private readonly spawn5kBtn: HTMLButtonElement;
  private readonly spawn10kBtn: HTMLButtonElement;
  private readonly clearUnitsBtn: HTMLButtonElement;
  private readonly buildingButtons: ReadonlyArray<{
    readonly id: PlaceableBuildingId;
    readonly cost: number;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly eraseToolBtn: HTMLButtonElement;
  private readonly centerBtn: HTMLButtonElement;

  private readonly scrubber: HTMLInputElement;
  private readonly timelineReadout: HTMLSpanElement;
  private readonly seekInfoReadout: HTMLSpanElement;
  private readonly branchHereBtn: HTMLButtonElement;
  private readonly jumpLiveBtn: HTMLButtonElement;
  private readonly exportReplayBtn: HTMLButtonElement;
  private readonly importReplayBtn: HTMLButtonElement;

  private readonly coopRoomInput: HTMLInputElement;
  private readonly coopConnectBtn: HTMLButtonElement;
  private readonly coopStatusReadout: HTMLSpanElement;
  private readonly coopApproveRewindBtn: HTMLButtonElement;
  private readonly coopSafeSpotBtn: HTMLButtonElement;
  private readonly coopBugBundleBtn: HTMLButtonElement;
  private latestSafeSpotTick = -1;

  private readonly matchDialog: HTMLDialogElement;
  private readonly matchTitleEl: HTMLHeadingElement;
  private readonly matchSubtitleEl: HTMLParagraphElement;
  private readonly matchTimeVal: HTMLElement;
  private readonly matchWaveVal: HTMLElement;
  private readonly matchCoreHpVal: HTMLElement;
  private readonly matchKillsVal: HTMLElement;
  private readonly matchPeakIncomeVal: HTMLElement;
  private readonly matchLostVal: HTMLElement;
  private readonly matchSeedVal: HTMLElement;
  private readonly retrySameSeedBtn: HTMLButtonElement;
  private readonly newSeedDialogBtn: HTMLButtonElement;
  private readonly rewindRetryBtn: HTMLButtonElement;

  private isScrubbing = false;
  private pendingRemoteScrubTick: number | null = null;
  private devDrawerOpen = false;
  private legendDrawerOpen = false;
  private lastKnownTick = 0;
  private lastKnownMinTick = 0;
  private lastKnownMaxTick = 0;
  private dismissedOutcome: MatchStatus = MATCH_STATUS_ACTIVE;
  private lastSnapshot: DevHudSnapshot | null = null;
  private prevWaveProgressTransform = '';
  private prevSliderMin = '';
  private prevSliderMax = '';
  private prevSliderVal = '';
  private prevHotbarTool: PaintToolMode | null = null;
  private prevHotbarBuildingId: PlaceableBuildingId | null = null;
  private prevHotbarCredits = -1;
  private prevPaused: boolean | null = null;
  private prevMuted: boolean | null = null;
  private prevShakeEnabled: boolean | null = null;
  private lastPlacementPulseSeq = 0;
  private placementPulseTimerId: number | null = null;
  private relayAlertTimerId: number | null = null;
  private disposed = false;

  public constructor(hostElement: HTMLElement, callbacks: DevHudCallbacks) {
    this.hostElement = hostElement;
    this.callbacks = callbacks;

    this.layer = createEl('div', 'pf-hud-layer');

    // --- Top stack: compact gameplay HUD bar + collapsible Dev telemetry drawer ---
    const topStack = createEl('div', 'pf-top-stack');

    const topBar = createEl('section', 'pf-panel pf-top-bar');
    topBar.setAttribute('aria-label', 'Match status and resources');
    this.topBar = topBar;

    const primaryRow = createEl('div', 'pf-row pf-match-row');

    const identityGroup = createEl('div', 'pf-row pf-identity-group');
    const brand = createEl('span', 'pf-brand', 'PYLON FALL');
    this.backendPill = createEl('span', 'pf-pill', 'INIT');
    this.statePill = createEl('span', 'pf-pill', 'LIVE');
    this.statePill.dataset['state'] = 'live';
    identityGroup.append(brand, this.backendPill, this.statePill);

    const waveCluster = createEl('div', 'pf-wave-cluster');
    const waveHeader = createEl('div', 'pf-wave-header');
    this.waveBadge = createEl('span', 'pf-wave-badge', `WAVE 1/${WAVE_PHASE_COUNT} · CALM`);
    this.waveBadge.dataset['phase'] = 'calm';
    this.waveTimerVal = createEl(
      'span',
      'pf-wave-timer',
      `0:00 / ${formatMatchClock(MATCH_CONFIG.durationTicks)}`,
    );
    const initialBurst = WAVE_SPAWN_BURSTS[0];
    this.waveCountdownVal = createEl(
      'span',
      'pf-wave-countdown',
      initialBurst !== undefined
        ? formatWaveBurstForecast(initialBurst, initialBurst.triggerTick)
        : `Hold ${formatMatchClock(MATCH_CONFIG.durationTicks)}`,
    );
    this.waveCountdownVal.dataset['urgent'] = 'false';
    waveHeader.append(this.waveBadge, this.waveTimerVal, this.waveCountdownVal);

    const waveProgress = createEl('div', 'pf-wave-progress');
    waveProgress.setAttribute('aria-hidden', 'true');
    this.waveProgressFill = createEl('div', 'pf-wave-progress-fill');
    waveProgress.appendChild(this.waveProgressFill);
    waveCluster.append(waveHeader, waveProgress);

    const primaryMetrics = createEl('div', 'pf-metrics pf-primary-metrics');
    const creditsM = createMetric('CREDITS');
    const coreM = createMetric('CORE');
    const powerM = createMetric('POWER');
    const killsM = createMetric('KILLS');
    const unitsM = createMetric('UNITS');

    this.creditsVal = creditsM.value;
    this.coreVal = coreM.value;
    this.powerVal = powerM.value;
    this.killsVal = killsM.value;
    this.unitsVal = unitsM.value;

    primaryMetrics.append(
      creditsM.root,
      coreM.root,
      powerM.root,
      killsM.root,
      unitsM.root,
    );

    const topActions = createEl('div', 'pf-btn-group pf-top-actions');
    this.pauseBtn = createButton('Pause', 'pf-btn-accent pf-pause-btn', 'Pause / Resume (Space)');
    this.legendToggleBtn = createButton(
      'Legend',
      'pf-legend-toggle',
      'Toggle field guide for ore nodes, terrain, enemies & power states (L)',
    );
    this.legendToggleBtn.prepend(createToolIconSvg('legend', 14));
    this.legendToggleBtn.setAttribute('aria-expanded', 'false');
    this.legendToggleBtn.setAttribute('aria-controls', 'pf-legend-drawer');
    this.muteBtn = createButton('Mute', 'pf-btn-mute', 'Toggle procedural audio mute (M)');
    this.muteBtn.setAttribute('aria-pressed', 'false');
    this.shakeBtn = createButton(
      'Shake',
      'pf-btn-shake',
      'Toggle combat camera shake (auto-disabled under reduced motion)',
    );
    this.shakeBtn.setAttribute('aria-pressed', 'true');
    this.devToggleBtn = createButton(
      'Dev',
      'pf-dev-toggle',
      'Toggle developer telemetry, sandbox spawners & rewind scrubber (`)',
    );
    this.devToggleBtn.setAttribute('aria-expanded', 'false');
    this.devToggleBtn.setAttribute('aria-controls', 'pf-dev-drawer');
    this.topApproveRewindBtn = createButton(
      'Approve Rewind',
      'pf-btn-warn',
      'Approve teammate rewind vote',
    );
    this.topApproveRewindBtn.hidden = true;
    topActions.append(
      this.topApproveRewindBtn,
      this.pauseBtn,
      this.legendToggleBtn,
      this.muteBtn,
      this.shakeBtn,
      this.devToggleBtn,
    );

    primaryRow.append(identityGroup, waveCluster, primaryMetrics, topActions);

    this.errorBanner = createEl('div', 'pf-error-banner');
    this.errorBanner.setAttribute('role', 'alert');

    this.relayAlertBanner = createEl('div', 'pf-relay-alert', 'RELAY SEVERED!');
    this.relayAlertBanner.setAttribute('role', 'status');
    this.relayAlertBanner.setAttribute('aria-live', 'polite');
    this.relayAlertBanner.setAttribute('aria-atomic', 'true');
    this.relayAlertBanner.dataset['visible'] = 'false';

    topBar.append(primaryRow, this.errorBanner);

    // --- Toggleable Developer Telemetry, Sandbox Controls & Rewind Drawer ---
    this.devDrawer = createEl('section', 'pf-panel pf-dev-drawer');
    this.devDrawer.id = 'pf-dev-drawer';
    this.devDrawer.dataset['open'] = 'false';
    this.devDrawer.setAttribute('aria-label', 'Developer telemetry, sandbox controls and timeline');

    const devMetricsRow = createEl('div', 'pf-row');
    const devMetrics = createEl('div', 'pf-metrics pf-dev-metrics');
    const fpsM = createMetric('FPS');
    const simM = createMetric('SIM');
    const tickM = createMetric('TICK');
    const branchM = createMetric('BRANCH');
    const wallsM = createMetric('WALLS');
    const hashM = createMetric('HASH');

    this.fpsVal = fpsM.value;
    this.simMsVal = simM.value;
    this.tickVal = tickM.value;
    this.branchVal = branchM.value;
    this.wallsVal = wallsM.value;
    this.hashVal = hashM.value;

    devMetrics.append(
      fpsM.root,
      simM.root,
      tickM.root,
      branchM.root,
      wallsM.root,
      hashM.root,
    );
    devMetricsRow.appendChild(devMetrics);

    const devControlsRow = createEl('div', 'pf-row');

    const stepGroup = createEl('div', 'pf-btn-group');
    this.stepBtn = createButton('Step +1', undefined, 'Advance 1 deterministic tick (50 ms)');
    stepGroup.appendChild(this.stepBtn);

    const presetGroup = createEl('div', 'pf-btn-group');
    const presetButtons: Array<{
      readonly id: PresetId;
      readonly btn: HTMLButtonElement;
    }> = [];
    for (let i = 0; i < PRESET_DISPLAY_ORDER.length; i++) {
      const presetId = PRESET_DISPLAY_ORDER[i];
      if (presetId === undefined) continue;
      const presetDef = PRESET_DEFS[presetId];
      const btn = createButton(presetDef.label, undefined, presetDef.title);
      presetGroup.appendChild(btn);
      presetButtons.push({ id: presetId, btn });
    }
    this.presetButtons = presetButtons;
    this.resetBtn = createButton(
      'New Seed',
      undefined,
      'Generate a fresh deterministic map seed',
    );
    presetGroup.appendChild(this.resetBtn);

    const spawnGroup = createEl('div', 'pf-btn-group');
    this.spawn1kBtn = createButton(
      '+1k',
      undefined,
      `Spawn ${HUD_CONFIG.spawnBatchSmall.toLocaleString()} mixed enemies around perimeter`,
    );
    this.spawn5kBtn = createButton(
      '+5k',
      'pf-btn-warn',
      `Spawn ${HUD_CONFIG.spawnBatchMedium.toLocaleString()} mixed enemies around perimeter`,
    );
    this.spawn10kBtn = createButton(
      '+10k',
      'pf-btn-warn',
      `Spawn ${HUD_CONFIG.spawnBatchLarge.toLocaleString()} mixed enemies around perimeter`,
    );
    this.clearUnitsBtn = createButton('Clear', 'pf-btn-danger', 'Clear all active enemies');
    spawnGroup.append(this.spawn1kBtn, this.spawn5kBtn, this.spawn10kBtn, this.clearUnitsBtn);

    devControlsRow.append(
      stepGroup,
      createEl('span', 'pf-divider'),
      presetGroup,
      createEl('span', 'pf-divider'),
      spawnGroup,
    );

    const timelineWrap = createEl('div', 'pf-timeline-section');
    const timelineHeader = createEl('div', 'pf-timeline-header');
    const titleWrap = createEl('div', 'pf-timeline-title');
    const scrubberLabel = createEl('label', undefined, 'Rewind Scrubber');
    scrubberLabel.htmlFor = 'pf-rewind-scrubber';
    this.timelineReadout = createEl('span', 'pf-metric-value', 'Tick 0 / 0 · Branch #0');
    this.seekInfoReadout = createEl('span', 'pf-hint', 'Snapshots: 1');
    titleWrap.append(scrubberLabel, this.timelineReadout);
    timelineHeader.append(titleWrap, this.seekInfoReadout);

    const scrubberRow = createEl('div', 'pf-scrubber-row');
    this.scrubber = createEl('input', 'pf-scrubber');
    this.scrubber.id = 'pf-rewind-scrubber';
    this.scrubber.type = 'range';
    this.scrubber.min = '0';
    this.scrubber.max = '0';
    this.scrubber.step = '1';
    this.scrubber.value = '0';
    this.scrubber.setAttribute('aria-valuetext', 'Tick 0 of 0, Branch 0');

    this.branchHereBtn = createButton(
      'Branch Here',
      'pf-btn-warn',
      'Fork timeline at current scrubbed tick (increments branchId & prunes future)',
    );
    this.jumpLiveBtn = createButton(
      'Jump Live',
      'pf-btn-accent',
      'Return to latest recorded tick on active branch',
    );
    this.jumpLiveBtn.disabled = true;

    this.exportReplayBtn = createButton(
      'Export Replay',
      undefined,
      'Download compact SWMR binary replay (0..currentTick)',
    );
    this.importReplayBtn = createButton(
      'Import Replay',
      undefined,
      'Load a local same-version SWMR binary replay for timeline inspection',
    );

    scrubberRow.append(
      this.scrubber,
      this.branchHereBtn,
      this.jumpLiveBtn,
      this.exportReplayBtn,
      this.importReplayBtn,
    );
    timelineWrap.append(timelineHeader, scrubberRow);

    const coopWrap = createEl('div', 'pf-timeline-section');
    const coopRow = createEl('div', 'pf-row');
    const coopLabel = createEl('label', 'pf-metric-label', 'Co-op Room');
    coopLabel.htmlFor = 'pf-coop-room-input';

    this.coopRoomInput = createEl('input');
    this.coopRoomInput.id = 'pf-coop-room-input';
    this.coopRoomInput.name = 'coopRoom';
    this.coopRoomInput.type = 'text';
    this.coopRoomInput.value = 'canyon-1';
    this.coopRoomInput.maxLength = 32;
    this.coopRoomInput.autocomplete = 'off';
    this.coopRoomInput.spellcheck = false;
    this.coopRoomInput.style.width = '128px';
    this.coopRoomInput.style.minHeight = '28px';
    this.coopRoomInput.style.padding = '4px 8px';
    this.coopRoomInput.style.borderRadius = '6px';
    this.coopRoomInput.style.border = '1px solid var(--panel-border)';
    this.coopRoomInput.style.background = 'var(--surface)';
    this.coopRoomInput.style.color = 'var(--text-primary)';
    this.coopRoomInput.style.fontFamily = 'inherit';
    this.coopRoomInput.style.fontSize = '12px';

    this.coopConnectBtn = createButton(
      'Join Co-op',
      'pf-btn-accent',
      'Connect or disconnect from a Cloudflare Durable Object Co-op Relay Room',
    );
    this.coopStatusReadout = createEl(
      'span',
      'pf-metric-value',
      'Offline · Local 20Hz Clock',
    );
    this.coopApproveRewindBtn = createButton(
      'Approve Rewind',
      'pf-btn-warn',
      'Vote to approve peer rewind proposal',
    );
    this.coopApproveRewindBtn.hidden = true;

    this.coopSafeSpotBtn = createButton(
      'Safe-Spot Rewind',
      'pf-btn-warn',
      'Propose rewind to latest teammate disconnect Safe-Spot tick',
    );
    this.coopSafeSpotBtn.hidden = true;

    this.coopBugBundleBtn = createButton(
      'Export Bug Bundle',
      'pf-btn-danger',
      'Download 0..T command stream + subsystem hashes diagnostic JSON',
    );
    this.coopBugBundleBtn.hidden = true;

    coopRow.append(
      coopLabel,
      this.coopRoomInput,
      this.coopConnectBtn,
      this.coopStatusReadout,
      this.coopApproveRewindBtn,
      this.coopSafeSpotBtn,
      this.coopBugBundleBtn,
    );
    coopWrap.appendChild(coopRow);

    this.devDrawer.append(devMetricsRow, devControlsRow, timelineWrap, coopWrap);
    topStack.append(topBar, this.devDrawer, this.relayAlertBanner);

    // --- Toggleable Field Guide / Map Legend Drawer ---
    this.legendDrawer = createEl('aside', 'pf-panel pf-legend-drawer');
    this.legendDrawer.id = 'pf-legend-drawer';
    this.legendDrawer.dataset['open'] = 'false';
    this.legendDrawer.setAttribute('aria-label', 'Field guide and map legend');

    const legendHeader = createEl('div', 'pf-legend-header');
    const legendHeading = createEl('h2', 'pf-legend-title', 'Field Guide & Legend');
    this.legendCloseBtn = createButton('Close', 'pf-btn-sm', 'Close field guide (L or Esc)');
    legendHeader.append(legendHeading, this.legendCloseBtn);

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

    const terrainSec = createEl('div', 'pf-legend-section');
    terrainSec.append(
      createEl('h3', 'pf-legend-section-title', 'Resource Nodes & Terrain'),
      buildLegendRow(
        createTileIconSvg(TILE_ORE, 20),
        'Ore Vein',
        `Unlimited · +${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/s`,
        'Starter veins near Core. Never deplete; place a powered Extractor (3).',
      ),
      buildLegendRow(
        createTileIconSvg(TILE_ORE_RICH, 20),
        'Rich Ore Vein',
        `Unlimited · +${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`,
        'Outer crystal veins (+60% yield). Chain Relay Pylons (2) to harvest.',
      ),
      buildLegendRow(
        createTileIconSvg(TILE_ROUGH, 20),
        'Rough Ground',
        '70% Enemy Speed',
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
        '15s Telegraph',
        'Wave rift. Pulses crimson with lane chevrons 15s before each burst.',
      ),
      buildLegendRow(
        createBuildingIconSvg(BUILDING_CORE, 20),
        'Core HQ',
        `${BUILDING_DEFS[BUILDING_CORE].relayRangeTiles}-Tile Power`,
        'Central power origin (5,000 HP). Hold for 5:00 to win.',
      ),
    );

    const enemiesSec = createEl('div', 'pf-legend-section');
    const swarmerDef = UNIT_DEFS[UNIT_KIND_SWARMER];
    const breakerDef = UNIT_DEFS[UNIT_KIND_BREAKER];
    const runnerDef = UNIT_DEFS[UNIT_KIND_RUNNER];
    enemiesSec.append(
      createEl('h3', 'pf-legend-section-title', 'Enemies & Best Counters'),
      buildLegendRow(
        createEnemyIconSvg(UNIT_KIND_SWARMER, 20),
        swarmerDef.label,
        `${swarmerDef.maxHp} HP · 0 Armor`,
        'Mass swarm floods. Counter with Gatling (5) or Mortar (6).',
      ),
      buildLegendRow(
        createEnemyIconSvg(UNIT_KIND_BREAKER, 20),
        breakerDef.label,
        `${breakerDef.maxHp} HP · ${breakerDef.armor} Armor`,
        'Deals 2.5x wall damage; shrugs off Mortar/Gatling. Counter with Laser (7).',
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
    addPowerChip('warn', 'Draining', 'Short backup cap');
    addPowerChip('danger', 'Unpowered', 'Link a Pylon (2)');
    powerSec.append(
      createEl('h3', 'pf-legend-section-title', 'Power Grid States'),
      powerList,
    );

    this.legendDrawer.append(legendHeader, terrainSec, enemiesSec, powerSec);

    // --- Contextual Bottom-Right Hover Inspector Card ---
    this.inspectorCard = createEl('aside', 'pf-panel pf-inspector');
    this.inspectorCard.dataset['visible'] = 'false';
    this.inspectorCard.setAttribute('aria-label', 'Hovered tile inspector');
    const inspHeader = createEl('div', 'pf-inspector-header');
    this.inspectorIconSlot = createEl('span', 'pf-inspector-icon');
    const inspTitles = createEl('div', 'pf-inspector-titles');
    const inspTitleRow = createEl('div', 'pf-inspector-title-row');
    this.inspectorTitle = createEl('h2', 'pf-inspector-title', '');
    this.inspectorCoords = createEl('span', 'pf-inspector-coords', '');
    inspTitleRow.append(this.inspectorTitle, this.inspectorCoords);
    this.inspectorSubtitle = createEl('p', 'pf-inspector-subtitle', '');
    inspTitles.append(inspTitleRow, this.inspectorSubtitle);
    this.inspectorStatus = createEl('span', 'pf-inspector-status', '');
    this.inspectorStatus.dataset['tone'] = 'neutral';
    inspHeader.append(this.inspectorIconSlot, inspTitles, this.inspectorStatus);

    this.inspectorHpWrap = createEl('div', 'pf-inspector-hp');
    this.inspectorHpWrap.hidden = true;
    const inspHpRow = createEl('div', 'pf-inspector-hp-row');
    inspHpRow.append(createEl('span', 'pf-inspector-hp-label', 'Integrity'));
    this.inspectorHpText = createEl('span', 'pf-inspector-hp-val', '');
    inspHpRow.appendChild(this.inspectorHpText);
    const inspHpTrack = createEl('div', 'pf-inspector-hp-track');
    this.inspectorHpFill = createEl('div', 'pf-inspector-hp-fill');
    inspHpTrack.appendChild(this.inspectorHpFill);
    this.inspectorHpWrap.append(inspHpRow, inspHpTrack);

    this.inspectorResourceNote = createEl('div', 'pf-inspector-resource');
    this.inspectorResourceNote.hidden = true;

    this.inspectorStats = createEl('dl', 'pf-inspector-stats');
    this.inspectorDesc = createEl('p', 'pf-inspector-desc', '');

    this.inspectorCard.append(
      inspHeader,
      this.inspectorHpWrap,
      this.inspectorResourceNote,
      this.inspectorStats,
      this.inspectorDesc,
    );

    // --- Bottom stack: non-blocking placement reason badge + accessible Build Hotbar ---
    const bottomStack = createEl('div', 'pf-bottom-stack');

    this.placementBadge = createEl('div', 'pf-placement-badge');
    this.placementBadge.setAttribute('role', 'status');
    this.placementBadge.setAttribute('aria-live', 'polite');
    this.placementBadge.setAttribute('aria-atomic', 'true');
    this.placementBadge.dataset['visible'] = 'false';
    this.placementBadge.dataset['tone'] = 'error';
    this.placementBadge.dataset['pulse'] = 'false';

    const hotbarDock = createEl('section', 'pf-panel pf-hotbar-dock');
    hotbarDock.setAttribute('aria-label', 'Build hotbar');
    this.hotbarDock = hotbarDock;

    const toolbar = createEl('div', 'pf-hotbar-toolbar');
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('focusgroup', 'toolbar wrap');
    toolbar.setAttribute('aria-label', 'Build structures and turrets');

    const infraGroup = createEl('div', 'pf-btn-group pf-hotbar-group');
    infraGroup.setAttribute('role', 'group');
    infraGroup.setAttribute('aria-label', 'Infrastructure');

    const turretGroup = createEl('div', 'pf-btn-group pf-hotbar-group');
    turretGroup.setAttribute('role', 'group');
    turretGroup.setAttribute('aria-label', 'Turrets');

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
        createEl('span', 'pf-hotbar-cost', `${def.buildCost} cr`),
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

    const toolGroup = createEl('div', 'pf-btn-group pf-hotbar-group');
    toolGroup.setAttribute('role', 'group');
    toolGroup.setAttribute('aria-label', 'Tools');

    this.eraseToolBtn = createEl('button', 'pf-btn pf-hotbar-tool');
    this.eraseToolBtn.type = 'button';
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
    this.centerBtn.title = 'Center camera on Core (C)';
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
    controlsBtn.setAttribute('popovertarget', 'pf-controls-popover');
    controlsBtn.title = 'Keyboard & mouse controls';
    const controlsTop = createEl('span', 'pf-hotbar-top');
    controlsTop.append(createEl('span', 'pf-hotbar-label', '? Controls'));
    const controlsMeta = createEl('span', 'pf-hotbar-meta');
    controlsMeta.append(createEl('span', 'pf-hotbar-role', 'Shortcuts'));
    controlsBtn.append(controlsTop, controlsMeta);

    const controlsPopover = createEl('div', 'pf-panel pf-controls-popover');
    controlsPopover.id = 'pf-controls-popover';
    controlsPopover.setAttribute('popover', 'auto');
    controlsPopover.setAttribute('aria-label', 'Keyboard and mouse controls');
    const controlsTitle = createEl('h2', 'pf-controls-title', 'Controls');
    const controlsList = createEl('dl', 'pf-controls-list');
    const controlRows: ReadonlyArray<readonly [string, string]> = [
      ['WASD / Arrows', 'Pan camera'],
      ['Scroll / Pinch', 'Zoom at cursor'],
      ['1–8', 'Select structure'],
      ['LMB / Drag', 'Place / paint'],
      ['RMB / X', 'Erase (50% refund)'],
      ['Hover', 'Inspect tile or unit'],
      ['C', 'Center on Core'],
      ['Space', 'Pause / resume'],
      ['L', 'Field Guide'],
      ['M', 'Mute audio'],
      ['`', 'Developer tools'],
    ];
    for (let i = 0; i < controlRows.length; i++) {
      const pair = controlRows[i];
      if (pair === undefined) continue;
      const row = createEl('div', 'pf-controls-row');
      const dt = createEl('dt', 'pf-controls-key');
      dt.appendChild(createEl('kbd', 'pf-kbd', pair[0]));
      const dd = createEl('dd', 'pf-controls-desc', pair[1]);
      row.append(dt, dd);
      controlsList.appendChild(row);
    }
    controlsPopover.append(controlsTitle, controlsList);

    toolGroup.append(this.eraseToolBtn, this.centerBtn, controlsBtn);
    toolbarItems.push(this.eraseToolBtn, this.centerBtn, controlsBtn);

    const sep1 = createEl('span', 'pf-divider');
    sep1.setAttribute('role', 'separator');
    sep1.setAttribute('aria-orientation', 'vertical');
    const sep2 = createEl('span', 'pf-divider');
    sep2.setAttribute('role', 'separator');
    sep2.setAttribute('aria-orientation', 'vertical');

    toolbar.append(infraGroup, sep1, turretGroup, sep2, toolGroup);
    installToolbarFocusFallback(toolbar, toolbarItems);

    hotbarDock.append(toolbar);
    bottomStack.append(this.placementBadge, hotbarDock);

    // --- Native Modal <dialog> for Victory / Defeat Flow ---
    this.matchDialog = createEl('dialog', 'pf-match-dialog');
    this.matchDialog.setAttribute('aria-labelledby', 'pf-match-title');

    this.matchTitleEl = createEl('h1', 'pf-match-title', 'VICTORY');
    this.matchTitleEl.id = 'pf-match-title';
    this.matchSubtitleEl = createEl(
      'p',
      'pf-match-subtitle',
      'Core held through the 5:00 climax swarm.',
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

    this.matchTimeVal = timeStat.value;
    this.matchWaveVal = waveStat.value;
    this.matchCoreHpVal = coreHpStat.value;
    this.matchKillsVal = killsStat.value;
    this.matchPeakIncomeVal = peakIncomeStat.value;
    this.matchLostVal = lostStat.value;
    this.matchSeedVal = seedStat.value;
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

    this.newSeedDialogBtn = createEl(
      'button',
      'pf-btn pf-match-btn',
      'New Seed',
    );
    this.newSeedDialogBtn.type = 'submit';
    this.newSeedDialogBtn.value = 'new-seed';

    this.rewindRetryBtn = createEl(
      'button',
      'pf-btn pf-btn-warn pf-match-btn',
      'Rewind 15s & Retry',
    );
    this.rewindRetryBtn.type = 'submit';
    this.rewindRetryBtn.value = 'rewind-retry';

    const continueBtn = createEl('button', 'pf-btn pf-match-btn', 'Continue Sandbox');
    continueBtn.type = 'submit';
    continueBtn.value = 'continue';

    actionsForm.append(
      this.retrySameSeedBtn,
      this.newSeedDialogBtn,
      this.rewindRetryBtn,
      continueBtn,
    );
    this.matchDialog.append(
      this.matchTitleEl,
      this.matchSubtitleEl,
      statsList,
      actionsForm,
    );

    this.layer.append(
      topStack,
      this.legendDrawer,
      this.inspectorCard,
      bottomStack,
      controlsPopover,
      this.matchDialog,
    );
    this.hostElement.appendChild(this.layer);
    this.syncSliderCssVars();
    this.bindEvents();
  }

  public getHudSafeInsets(): HudSafeInsets {
    const hostRect = this.hostElement.getBoundingClientRect();
    const stageHeight = hostRect.height || window.innerHeight;
    const topRect = this.topBar.getBoundingClientRect();
    const bottomRect = this.hotbarDock.getBoundingClientRect();
    const top =
      topRect.height > 0
        ? Math.max(0, Math.ceil(topRect.bottom - hostRect.top) + 4)
        : 0;
    const bottom =
      bottomRect.height > 0
        ? Math.max(0, Math.ceil(hostRect.top + stageHeight - bottomRect.top) + 4)
        : 0;
    return { top, right: 0, bottom, left: 0 };
  }

  public observeChromeLayout(onChange: () => void): () => void {
    if (typeof ResizeObserver === 'undefined') {
      return () => undefined;
    }
    const observer = new ResizeObserver(() => {
      onChange();
    });
    observer.observe(this.hostElement);
    observer.observe(this.topBar);
    observer.observe(this.hotbarDock);
    return () => {
      observer.disconnect();
    };
  }

  public isLegendDrawerOpen(): boolean {
    return this.legendDrawerOpen;
  }

  public setLegendDrawerOpen(open: boolean): void {
    this.legendDrawerOpen = open;
    this.legendDrawer.dataset['open'] = open ? 'true' : 'false';
    this.legendToggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  public toggleLegendDrawer(): void {
    this.setLegendDrawerOpen(!this.legendDrawerOpen);
  }

  public isDevDrawerOpen(): boolean {
    return this.devDrawerOpen;
  }

  public setDevDrawerOpen(open: boolean): void {
    this.devDrawerOpen = open;
    this.devDrawer.dataset['open'] = open ? 'true' : 'false';
    this.devToggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && this.lastSnapshot !== null) {
      this.updateDevDrawer(this.lastSnapshot);
    }
  }

  public toggleDevDrawer(): void {
    this.setDevDrawerOpen(!this.devDrawerOpen);
  }

  public isMatchDialogOpen(): boolean {
    return this.matchDialog.open;
  }

  public resetMatchOverlay(): void {
    this.dismissedOutcome = MATCH_STATUS_ACTIVE;
    if (this.matchDialog.open) {
      this.matchDialog.close();
    }
    this.clearRelaySeveredAlert();
  }

  public triggerRelaySeveredAlert(): void {
    if (this.disposed) return;
    if (this.relayAlertTimerId !== null) {
      window.clearTimeout(this.relayAlertTimerId);
      this.relayAlertTimerId = null;
    }
    setDataIfChanged(this.relayAlertBanner, 'visible', 'true');
    this.relayAlertTimerId = window.setTimeout(() => {
      this.relayAlertTimerId = null;
      if (!this.disposed) {
        setDataIfChanged(this.relayAlertBanner, 'visible', 'false');
      }
    }, JUICE_THEME.pylonAlertDurationMs);
  }

  public clearRelaySeveredAlert(): void {
    if (this.relayAlertTimerId !== null) {
      window.clearTimeout(this.relayAlertTimerId);
      this.relayAlertTimerId = null;
    }
    setDataIfChanged(this.relayAlertBanner, 'visible', 'false');
  }

  public showError(message: string | null): void {
    if (message === null || message.length === 0) {
      this.errorBanner.textContent = '';
      this.errorBanner.dataset['visible'] = 'false';
      return;
    }
    this.errorBanner.textContent = `Worker error: ${message}`;
    this.errorBanner.dataset['visible'] = 'true';
  }

  public setTileInspection(inspection: TileInspection | null): void {
    if (this.disposed) return;
    if (inspection === null || this.matchDialog.open) {
      setDataIfChanged(this.inspectorCard, 'visible', 'false');
      return;
    }

    this.inspectorIconSlot.replaceChildren(
      inspection.subjectKind === 'building'
        ? createBuildingIconSvg(inspection.buildingId, 24)
        : createTileIconSvg(inspection.tileId, 24),
    );
    setTextIfChanged(this.inspectorTitle, inspection.title);
    setTextIfChanged(
      this.inspectorCoords,
      `(${inspection.tileX}, ${inspection.tileY})`,
    );
    setTextIfChanged(this.inspectorSubtitle, inspection.subtitle);
    setTextIfChanged(this.inspectorStatus, inspection.statusLabel);
    setDataIfChanged(this.inspectorStatus, 'tone', inspection.statusTone);

    if (inspection.hp !== null && inspection.maxHp !== null && inspection.maxHp > 0) {
      this.inspectorHpWrap.hidden = false;
      const ratio = Math.max(0, Math.min(1, inspection.hp / inspection.maxHp));
      setTextIfChanged(
        this.inspectorHpText,
        `${inspection.hp.toLocaleString()} / ${inspection.maxHp.toLocaleString()}`,
      );
      this.inspectorHpFill.style.transform = `scaleX(${ratio.toFixed(3)})`;
      const hpTone =
        ratio <= 0.35 ? 'danger' : ratio <= 0.65 ? 'warn' : 'ok';
      setDataIfChanged(this.inspectorHpFill, 'tone', hpTone);
    } else {
      this.inspectorHpWrap.hidden = true;
    }

    if (inspection.resourceNote !== null) {
      this.inspectorResourceNote.hidden = false;
      setTextIfChanged(this.inspectorResourceNote, inspection.resourceNote);
    } else {
      this.inspectorResourceNote.hidden = true;
    }

    this.inspectorStats.replaceChildren();
    for (let i = 0; i < inspection.stats.length; i++) {
      const stat = inspection.stats[i];
      if (stat === undefined) continue;
      const cell = createEl('div', 'pf-inspector-stat');
      cell.append(
        createEl('dt', 'pf-inspector-stat-label', stat.label),
        createEl('dd', 'pf-inspector-stat-val', stat.value),
      );
      if (stat.tone !== undefined) {
        cell.dataset['tone'] = stat.tone;
      }
      this.inspectorStats.appendChild(cell);
    }

    setTextIfChanged(this.inspectorDesc, inspection.description);
    setDataIfChanged(this.inspectorCard, 'visible', 'true');
  }

  public setPlacementFeedback(feedback: PlacementFeedbackState | null): void {
    if (this.disposed) return;
    if (feedback === null || feedback.message.length === 0 || this.matchDialog.open) {
      setDataIfChanged(this.placementBadge, 'visible', 'false');
      setDataIfChanged(this.placementBadge, 'pulse', 'false');
      setTextIfChanged(this.placementBadge, '');
      return;
    }
    setTextIfChanged(this.placementBadge, feedback.message);
    setDataIfChanged(this.placementBadge, 'tone', feedback.tone);
    setDataIfChanged(this.placementBadge, 'visible', 'true');

    if (feedback.pulseSeq !== this.lastPlacementPulseSeq) {
      this.lastPlacementPulseSeq = feedback.pulseSeq;
      if (this.placementPulseTimerId !== null) {
        window.clearTimeout(this.placementPulseTimerId);
        this.placementPulseTimerId = null;
      }
      this.placementBadge.dataset['pulse'] = 'false';
      // Restart CSS pulse cleanly on repeated rejected clicks
      void this.placementBadge.offsetWidth;
      this.placementBadge.dataset['pulse'] = 'true';
      this.placementPulseTimerId = window.setTimeout(() => {
        this.placementPulseTimerId = null;
        if (!this.disposed) {
          this.placementBadge.dataset['pulse'] = 'false';
        }
      }, 280);
    }
  }

  public update(snapshot: DevHudSnapshot): void {
    if (this.disposed) return;
    this.lastSnapshot = snapshot;

    const tel = snapshot.telemetry;
    const tick = tel?.tick ?? 0;
    const minTick = tel?.minReplayableTick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const paused = tel?.paused ?? false;
    const isRewound = tick < maxTick;

    this.lastKnownTick = tick;
    this.lastKnownMinTick = minTick;
    this.lastKnownMaxTick = maxTick;

    setTextIfChanged(this.backendPill, snapshot.backendName);

    let stateText: string;
    let stateKey: string;
    if (snapshot.matchStatus === MATCH_STATUS_VICTORY) {
      stateText = 'VICTORY';
      stateKey = 'victory';
    } else if (snapshot.matchStatus === MATCH_STATUS_DEFEAT) {
      stateText = 'DEFEAT';
      stateKey = 'defeat';
    } else if (isRewound) {
      stateText = paused ? 'REWIND · PAUSED' : 'REPLAY';
      stateKey = 'rewind';
    } else if (paused) {
      stateText = 'PAUSED';
      stateKey = 'paused';
    } else {
      stateText = 'LIVE';
      stateKey = 'live';
    }
    setTextIfChanged(this.statePill, stateText);
    setDataIfChanged(this.statePill, 'state', stateKey);

    // Wave badge, match clock, countdown & compositor-only scaleX progress bar
    const phaseDef = getWavePhaseById(snapshot.wave);
    const durationTicks = Math.max(1, snapshot.matchDurationTicks);
    const displayTick =
      snapshot.matchStatus !== MATCH_STATUS_ACTIVE && snapshot.matchEndTick > 0
        ? snapshot.matchEndTick
        : tick;
    const clampedTick = displayTick > durationTicks ? durationTicks : displayTick;
    const progressRatio = Math.min(1, Math.max(0, clampedTick / durationTicks));
    const progressTransform = `scaleX(${progressRatio.toFixed(3)})`;

    setTextIfChanged(
      this.waveBadge,
      `WAVE ${phaseDef.id}/${snapshot.waveCount} · ${phaseDef.label.toUpperCase()}`,
    );
    setDataIfChanged(this.waveBadge, 'phase', phaseDef.key);
    setTextIfChanged(
      this.waveTimerVal,
      `${formatMatchClock(clampedTick)} / ${formatMatchClock(durationTicks)}`,
    );
    if (progressTransform !== this.prevWaveProgressTransform) {
      this.waveProgressFill.style.transform = progressTransform;
      this.prevWaveProgressTransform = progressTransform;
    }

    let countdownText: string;
    let countdownUrgent = false;
    if (snapshot.matchStatus === MATCH_STATUS_VICTORY) {
      countdownText = 'Core Held!';
    } else if (snapshot.matchStatus === MATCH_STATUS_DEFEAT) {
      countdownText = 'Core Breached';
    } else if (snapshot.nextBurstIndex >= 0) {
      const nextBurst = WAVE_SPAWN_BURSTS[snapshot.nextBurstIndex];
      if (nextBurst !== undefined) {
        const ticksRemaining = Math.max(0, nextBurst.triggerTick - tick);
        countdownText = formatWaveBurstForecast(nextBurst, ticksRemaining);
        countdownUrgent = isWaveBurstTelegraphed(nextBurst, tick);
      } else {
        const remaining = Math.max(0, durationTicks - tick);
        countdownText = `Hold ${formatMatchClock(remaining)}`;
      }
    } else {
      const remaining = Math.max(0, durationTicks - tick);
      countdownText = `Hold ${formatMatchClock(remaining)}`;
    }
    setTextIfChanged(this.waveCountdownVal, countdownText);
    setDataIfChanged(
      this.waveCountdownVal,
      'urgent',
      countdownUrgent ? 'true' : 'false',
    );

    const totalPowerNodes =
      snapshot.poweredBuildings +
      snapshot.drainingBuildings +
      snapshot.unpoweredBuildings;
    const powerSuffix =
      snapshot.drainingBuildings > 0
        ? ` (${snapshot.drainingBuildings} drain)`
        : snapshot.unpoweredBuildings > 0
          ? ` (${snapshot.unpoweredBuildings} off)`
          : '';

    setTextIfChanged(this.unitsVal, `${tel?.activeUnits ?? 0} / ${snapshot.maxUnits}`);
    setTextIfChanged(
      this.creditsVal,
      `${snapshot.credits} (+${snapshot.incomePerSec}/s)`,
    );
    setTextIfChanged(
      this.powerVal,
      `${snapshot.poweredBuildings}/${totalPowerNodes}${powerSuffix}`,
    );
    setTextIfChanged(this.coreVal, `${snapshot.coreHp}/${snapshot.coreMaxHp}`);
    const coreCritical =
      snapshot.coreMaxHp > 0 &&
      snapshot.coreHp * HUD_CONFIG.progressScalePct <=
        snapshot.coreMaxHp * HUD_CONFIG.coreCriticalPct;
    setDataIfChanged(this.coreVal, 'critical', coreCritical ? 'true' : 'false');
    setTextIfChanged(this.killsVal, `${snapshot.totalKilled}`);

    // Dynamic action button label ("Pause" <-> "Play") without contradictory aria-pressed
    if (paused !== this.prevPaused) {
      this.prevPaused = paused;
      this.pauseBtn.textContent = paused ? 'Play (Space)' : 'Pause';
      this.pauseBtn.title = paused
        ? 'Resume simulation (Space)'
        : 'Pause simulation (Space)';
      setDataIfChanged(this.pauseBtn, 'paused', paused ? 'true' : 'false');
    }

    if (snapshot.muted !== this.prevMuted) {
      this.prevMuted = snapshot.muted;
      setAttrIfChanged(this.muteBtn, 'aria-pressed', snapshot.muted ? 'true' : 'false');
      this.muteBtn.title = snapshot.muted
        ? 'Unmute procedural audio (M)'
        : 'Mute procedural audio (M)';
    }

    if (snapshot.shakeEnabled !== this.prevShakeEnabled) {
      this.prevShakeEnabled = snapshot.shakeEnabled;
      setAttrIfChanged(
        this.shakeBtn,
        'aria-pressed',
        snapshot.shakeEnabled ? 'true' : 'false',
      );
      this.shakeBtn.title = snapshot.shakeEnabled
        ? 'Disable combat camera shake'
        : 'Enable combat camera shake';
    }

    if (
      snapshot.activeTool !== this.prevHotbarTool ||
      snapshot.selectedBuildingId !== this.prevHotbarBuildingId ||
      snapshot.credits !== this.prevHotbarCredits
    ) {
      this.prevHotbarTool = snapshot.activeTool;
      this.prevHotbarBuildingId = snapshot.selectedBuildingId;
      this.prevHotbarCredits = snapshot.credits;
      for (let i = 0; i < this.buildingButtons.length; i++) {
        const entry = this.buildingButtons[i];
        if (entry === undefined) continue;
        const pressed =
          snapshot.activeTool === 'place' &&
          snapshot.selectedBuildingId === entry.id;
        setAttrIfChanged(entry.btn, 'aria-pressed', pressed ? 'true' : 'false');
        setDataIfChanged(
          entry.btn,
          'affordable',
          snapshot.credits >= entry.cost ? 'true' : 'false',
        );
      }
      setAttrIfChanged(
        this.eraseToolBtn,
        'aria-pressed',
        snapshot.activeTool === 'remove' ? 'true' : 'false',
      );
    }

    const topCoop = snapshot.coopState;
    const topProposal = topCoop?.rewindProposal ?? null;
    if (
      topCoop !== undefined &&
      topCoop.phase === 'connected' &&
      topCoop.role !== 'spectator' &&
      topProposal !== null
    ) {
      const localVoted =
        topCoop.slot >= 1 &&
        (topProposal.votedMask & (1 << (topCoop.slot - 1))) !== 0;
      this.topApproveRewindBtn.hidden = false;
      if (this.topApproveRewindBtn.disabled !== localVoted) {
        this.topApproveRewindBtn.disabled = localVoted;
      }
      setTextIfChanged(
        this.topApproveRewindBtn,
        localVoted
          ? `Rewind Vote (${formatMatchClock(topProposal.targetTick)})`
          : `Approve Rewind (${formatMatchClock(topProposal.targetTick)})`,
      );
      if (!localVoted && this.matchDialog.open) {
        this.dismissedOutcome = snapshot.matchStatus;
        this.matchDialog.close();
      }
    } else if (!this.topApproveRewindBtn.hidden) {
      this.topApproveRewindBtn.hidden = true;
    }

    if (this.devDrawerOpen) {
      this.updateDevDrawer(snapshot);
    }

    this.syncMatchOverlay(snapshot, phaseDef.label, clampedTick, durationTicks);
  }

  private updateDevDrawer(snapshot: DevHudSnapshot): void {
    const tel = snapshot.telemetry;
    const tick = tel?.tick ?? 0;
    const minTick = tel?.minReplayableTick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const branchId = tel?.branchId ?? 0;
    const isRewound = tick < maxTick;

    setTextIfChanged(this.fpsVal, `${Math.round(snapshot.fps)}`);
    setTextIfChanged(
      this.simMsVal,
      tel !== null ? `${tel.simEmaMs.toFixed(1)} ms` : '0.0 ms',
    );
    setTextIfChanged(this.tickVal, `${tick}`);
    setTextIfChanged(this.branchVal, `#${branchId}`);
    setTextIfChanged(
      this.wallsVal,
      `${snapshot.wallsBuilt} (-${snapshot.wallsDestroyed})`,
    );
    setTextIfChanged(
      this.hashVal,
      `0x${(snapshot.rootHash >>> 0).toString(16).padStart(8, '0')}`,
    );

    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      setAttrIfChanged(
        entry.btn,
        'aria-pressed',
        snapshot.presetId === entry.id ? 'true' : 'false',
      );
    }

    const isRemote = tel?.clockMode === 'remote';
    const effectiveMin = isRemote ? 0 : minTick;
    const effectiveMax = maxTick >= effectiveMin ? maxTick : effectiveMin;
    const minStr = String(effectiveMin);
    const maxStr = String(effectiveMax);
    const prevMin = Number.parseInt(this.scrubber.min || '0', 10) || 0;
    if (effectiveMin <= prevMin) {
      if (this.scrubber.min !== minStr) {
        this.scrubber.min = minStr;
      }
      if (this.scrubber.max !== maxStr) {
        this.scrubber.max = maxStr;
      }
    } else {
      if (this.scrubber.max !== maxStr) {
        this.scrubber.max = maxStr;
      }
      if (this.scrubber.min !== minStr) {
        this.scrubber.min = minStr;
      }
    }
    if (!isRemote && this.pendingRemoteScrubTick !== null) {
      this.pendingRemoteScrubTick = null;
    }
    if (!this.isScrubbing) {
      const displayTarget =
        isRemote && this.pendingRemoteScrubTick !== null
          ? this.pendingRemoteScrubTick
          : tick;
      const clampedVal =
        displayTarget < effectiveMin
          ? effectiveMin
          : displayTarget > effectiveMax
            ? effectiveMax
            : displayTarget;
      const tickStr = String(clampedVal);
      if (this.scrubber.value !== tickStr) {
        this.scrubber.value = tickStr;
      }
    }
    setAttrIfChanged(
      this.scrubber,
      'aria-valuetext',
      `Tick ${tick} of ${effectiveMax}, Branch ${branchId}`,
    );
    this.syncSliderCssVars();

    setTextIfChanged(
      this.timelineReadout,
      `Tick ${tick} / ${effectiveMax} · Branch #${branchId} · Seed ${snapshot.seed}`,
    );
    if (tel !== null) {
      const seekSummary =
        tel.lastSeekTicks > 0
          ? ` · Last seek: ${tel.lastSeekTicks}t in ${tel.lastSeekMs.toFixed(1)} ms`
          : '';
      setTextIfChanged(
        this.seekInfoReadout,
        `Snapshots: ${tel.snapshotCount} · Pool free: ${tel.freeBufferCount}/3${seekSummary}`,
      );
    }

    const coop = snapshot.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const debugAllowed =
      !isCoopConnected ||
      ((coop.config.rulesFlags & RULE_FLAG_ALLOW_DEBUG_COMMANDS) !== 0 &&
        coop.role !== 'spectator');
    if (this.spawn1kBtn.disabled === debugAllowed) {
      this.spawn1kBtn.disabled = !debugAllowed;
      this.spawn5kBtn.disabled = !debugAllowed;
      this.spawn10kBtn.disabled = !debugAllowed;
      this.clearUnitsBtn.disabled = !debugAllowed;
    }

    if (this.stepBtn.disabled !== isRemote) {
      this.stepBtn.disabled = isRemote;
    }
    const branchDisabled =
      effectiveMax === 0 || (isRemote && (!isCoopConnected || coop.role === 'spectator'));
    if (this.branchHereBtn.disabled !== branchDisabled) {
      this.branchHereBtn.disabled = branchDisabled;
    }
    const jumpDisabled = !isRewound && this.pendingRemoteScrubTick === null;
    if (this.jumpLiveBtn.disabled !== jumpDisabled) {
      this.jumpLiveBtn.disabled = jumpDisabled;
    }
    const exportDisabled = minTick > 0;
    if (this.exportReplayBtn.disabled !== exportDisabled) {
      this.exportReplayBtn.disabled = exportDisabled;
    }
    if (this.importReplayBtn.disabled !== isRemote) {
      this.importReplayBtn.disabled = isRemote;
    }

    if (coop !== undefined) {
      const activeOrConnecting =
        coop.phase === 'connecting' || coop.phase === 'connected';
      setTextIfChanged(
        this.coopConnectBtn,
        activeOrConnecting ? 'Leave Co-op' : 'Join Co-op',
      );
      if (this.coopRoomInput.disabled !== activeOrConnecting) {
        this.coopRoomInput.disabled = activeOrConnecting;
      }
      if (coop.roomId !== null && document.activeElement !== this.coopRoomInput) {
        if (this.coopRoomInput.value !== coop.roomId) {
          this.coopRoomInput.value = coop.roomId;
        }
      }

      let statusText = 'Offline · Local 20Hz Clock';
      if (coop.phase === 'connecting') {
        statusText = `Connecting to "${coop.roomId ?? ''}"…`;
      } else if (coop.phase === 'connected') {
        const roleLabel =
          coop.role === 'spectator'
            ? 'Spectator'
            : `Slot #${coop.slot} (${coop.role ?? 'player'})`;
        statusText = `Room "${coop.roomId ?? ''}" · ${roleLabel} · ${coop.connectedPlayerCount}/${coop.config.playerCount} online`;
      } else if (coop.phase === 'error') {
        statusText = coop.lastError ?? 'Co-op connection error';
      }
      setTextIfChanged(this.coopStatusReadout, statusText);

      const proposal = coop.rewindProposal;
      if (proposal !== null && isCoopConnected && coop.role !== 'spectator') {
        this.coopApproveRewindBtn.hidden = false;
        setTextIfChanged(
          this.coopApproveRewindBtn,
          `Approve Rewind (${formatMatchClock(proposal.targetTick)})`,
        );
      } else {
        this.coopApproveRewindBtn.hidden = true;
      }

      const safeSpot = coop.latestSafeSpots[0];
      if (
        safeSpot !== undefined &&
        isCoopConnected &&
        coop.role !== 'spectator' &&
        safeSpot.tick <= effectiveMax
      ) {
        this.latestSafeSpotTick = safeSpot.tick;
        this.coopSafeSpotBtn.hidden = false;
        setTextIfChanged(
          this.coopSafeSpotBtn,
          `Safe-Spot (${formatMatchClock(safeSpot.tick)})`,
        );
      } else {
        this.latestSafeSpotTick = -1;
        this.coopSafeSpotBtn.hidden = true;
      }

      this.coopBugBundleBtn.hidden =
        !isCoopConnected && coop.desyncAlert === null;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.placementPulseTimerId !== null) {
      window.clearTimeout(this.placementPulseTimerId);
      this.placementPulseTimerId = null;
    }
    if (this.relayAlertTimerId !== null) {
      window.clearTimeout(this.relayAlertTimerId);
      this.relayAlertTimerId = null;
    }
    if (this.matchDialog.open) {
      this.matchDialog.close();
    }
    this.layer.remove();
  }

  private syncMatchOverlay(
    snapshot: DevHudSnapshot,
    phaseLabel: string,
    displayTick: number,
    durationTicks: number,
  ): void {
    const status = snapshot.matchStatus;
    if (status === MATCH_STATUS_ACTIVE) {
      this.dismissedOutcome = MATCH_STATUS_ACTIVE;
      if (this.matchDialog.open) {
        this.matchDialog.close();
      }
      return;
    }

    const isVictory = status === MATCH_STATUS_VICTORY;
    this.matchDialog.dataset['outcome'] = isVictory ? 'victory' : 'defeat';
    this.matchTitleEl.textContent = isVictory ? 'VICTORY' : 'DEFEAT';
    this.matchSubtitleEl.textContent = isVictory
      ? `Core held for ${formatMatchClock(durationTicks)} — all ${snapshot.waveCount} waves survived.`
      : `Core breached during Wave ${snapshot.wave} (${phaseLabel}). Retry this canyon seed or rewind 15s to fortify the choke.`;

    this.matchTimeVal.textContent = `${formatMatchClock(displayTick)} / ${formatMatchClock(durationTicks)}`;
    this.matchWaveVal.textContent = `${snapshot.wave} / ${snapshot.waveCount} (${phaseLabel})`;
    this.matchCoreHpVal.textContent = `${snapshot.coreHp}/${snapshot.coreMaxHp} (-${snapshot.coreDamageTaken} dmg)`;
    this.matchKillsVal.textContent = String(snapshot.totalKilled);
    this.matchPeakIncomeVal.textContent = `+${snapshot.peakIncomePerSec}/s`;
    this.matchLostVal.textContent = `${snapshot.buildingsDestroyed} / ${snapshot.pylonsLost}`;
    this.matchSeedVal.textContent = String(snapshot.seed);
    const isRemote = snapshot.telemetry?.clockMode === 'remote';
    const canRemoteRewind =
      snapshot.coopState?.phase === 'connected' &&
      snapshot.coopState.role !== 'spectator';
    this.rewindRetryBtn.hidden =
      (isRemote ? displayTick <= 0 : displayTick <= this.lastKnownMinTick) ||
      (isRemote && !canRemoteRewind);

    // Emphasize New Seed on Victory and Retry Same Seed on Defeat
    this.retrySameSeedBtn.classList.toggle('pf-btn-accent', !isVictory);
    this.newSeedDialogBtn.classList.toggle('pf-btn-accent', isVictory);
    this.retrySameSeedBtn.autofocus = !isVictory;
    this.newSeedDialogBtn.autofocus = isVictory;

    if (!this.matchDialog.open && this.dismissedOutcome !== status) {
      this.matchDialog.returnValue = '';
      this.matchDialog.showModal();
      const primaryBtn = isVictory ? this.newSeedDialogBtn : this.retrySameSeedBtn;
      primaryBtn.focus();
    }
  }

  private syncSliderCssVars(): void {
    const min = Number.parseInt(this.scrubber.min || '0', 10) || 0;
    const rawMax = Number.parseInt(this.scrubber.max || '0', 10) || 0;
    const max = rawMax > min ? rawMax : min + 1;
    const val = Number.parseInt(this.scrubber.value || '0', 10) || 0;
    const minStr = String(min);
    const maxStr = String(max);
    const valStr = String(val);
    if (minStr !== this.prevSliderMin) {
      this.scrubber.style.setProperty('--attr-min', minStr);
      this.prevSliderMin = minStr;
    }
    if (maxStr !== this.prevSliderMax) {
      this.scrubber.style.setProperty('--attr-max', maxStr);
      this.prevSliderMax = maxStr;
    }
    if (valStr !== this.prevSliderVal) {
      this.scrubber.style.setProperty('--control-value', valStr);
      this.prevSliderVal = valStr;
    }
  }

  private bindEvents(): void {
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());
    this.legendToggleBtn.addEventListener('click', () => this.toggleLegendDrawer());
    this.legendCloseBtn.addEventListener('click', () => this.setLegendDrawerOpen(false));
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());
    this.shakeBtn.addEventListener('click', () => this.callbacks.onToggleShake());
    this.devToggleBtn.addEventListener('click', () => this.toggleDevDrawer());
    this.stepBtn.addEventListener('click', () => this.callbacks.onStepOnce());
    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => this.callbacks.onSelectPreset(entry.id));
    }
    this.resetBtn.addEventListener('click', () => this.callbacks.onResetMap());
    this.spawn1kBtn.addEventListener('click', () =>
      this.callbacks.onSpawnUnits(HUD_CONFIG.spawnBatchSmall),
    );
    this.spawn5kBtn.addEventListener('click', () =>
      this.callbacks.onSpawnUnits(HUD_CONFIG.spawnBatchMedium),
    );
    this.spawn10kBtn.addEventListener('click', () =>
      this.callbacks.onSpawnUnits(HUD_CONFIG.spawnBatchLarge),
    );
    this.clearUnitsBtn.addEventListener('click', () => this.callbacks.onClearUnits());

    for (let i = 0; i < this.buildingButtons.length; i++) {
      const entry = this.buildingButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => this.callbacks.onSelectBuilding(entry.id));
    }
    this.eraseToolBtn.addEventListener('click', () => this.callbacks.onSelectTool('remove'));
    this.centerBtn.addEventListener('click', () => this.callbacks.onCenterCamera());

    const releaseScrubberCapture = (pointerId: number): void => {
      this.isScrubbing = false;
      if (
        typeof this.scrubber.hasPointerCapture === 'function' &&
        this.scrubber.hasPointerCapture(pointerId)
      ) {
        this.scrubber.releasePointerCapture(pointerId);
      }
    };
    this.scrubber.addEventListener('pointerdown', (event) => {
      this.isScrubbing = true;
      if (typeof this.scrubber.setPointerCapture === 'function') {
        try {
          this.scrubber.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events without an active pointer cannot be captured
        }
      }
    });
    this.scrubber.addEventListener('pointerup', (event) => {
      releaseScrubberCapture(event.pointerId);
    });
    this.scrubber.addEventListener('pointercancel', (event) => {
      releaseScrubberCapture(event.pointerId);
    });
    this.scrubber.addEventListener('lostpointercapture', () => {
      this.isScrubbing = false;
    });
    this.scrubber.addEventListener('change', () => {
      this.isScrubbing = false;
      this.syncSliderCssVars();
      const target = Number.parseInt(this.scrubber.value, 10);
      if (Number.isFinite(target)) {
        if (this.lastSnapshot?.telemetry?.clockMode === 'remote') {
          this.pendingRemoteScrubTick = target;
        }
        this.callbacks.onSeekTick(target);
      }
    });
    this.scrubber.addEventListener('input', () => {
      this.syncSliderCssVars();
      const target = Number.parseInt(this.scrubber.value, 10);
      if (Number.isFinite(target)) {
        if (this.lastSnapshot?.telemetry?.clockMode === 'remote') {
          this.pendingRemoteScrubTick = target;
        }
        this.callbacks.onSeekTick(target);
      }
    });

    this.branchHereBtn.addEventListener('click', () => {
      const target = Number.parseInt(this.scrubber.value, 10);
      const tick = Number.isFinite(target) ? target : this.lastKnownTick;
      this.pendingRemoteScrubTick = null;
      this.callbacks.onBranchAtTick(tick);
    });

    this.jumpLiveBtn.addEventListener('click', () => {
      this.isScrubbing = false;
      this.pendingRemoteScrubTick = null;
      if (this.lastKnownTick < this.lastKnownMaxTick) {
        this.callbacks.onJumpLive();
      }
    });

    this.exportReplayBtn.addEventListener('click', () => {
      this.callbacks.onExportReplay?.();
    });

    this.importReplayBtn.addEventListener('click', () => {
      if (this.callbacks.onImportReplayBytes === undefined) {
        return;
      }
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = '.swmr,application/octet-stream';
      picker.addEventListener(
        'change',
        () => {
          const file = picker.files?.[0];
          if (file === undefined) return;
          void file.arrayBuffer().then((buf) => {
            this.callbacks.onImportReplayBytes?.(new Uint8Array(buf));
          });
        },
        { once: true },
      );
      picker.click();
    });

    this.coopConnectBtn.addEventListener('click', () => {
      const coop = this.lastSnapshot?.coopState;
      if (coop?.phase === 'connected' || coop?.phase === 'connecting') {
        this.callbacks.onLeaveCoopRoom?.();
      } else {
        const roomId = this.coopRoomInput.value.trim();
        if (roomId.length > 0) {
          this.callbacks.onJoinCoopRoom?.(roomId);
        }
      }
    });

    this.coopApproveRewindBtn.addEventListener('click', () => {
      this.callbacks.onApproveCoopRewind?.();
    });
    this.topApproveRewindBtn.addEventListener('click', () => {
      this.callbacks.onApproveCoopRewind?.();
    });

    this.coopSafeSpotBtn.addEventListener('click', () => {
      if (this.latestSafeSpotTick >= 0) {
        this.callbacks.onBranchAtTick(this.latestSafeSpotTick);
      }
    });

    this.coopBugBundleBtn.addEventListener('click', () => {
      this.callbacks.onExportBugBundle?.();
    });

    this.matchDialog.addEventListener('close', () => {
      const action = this.matchDialog.returnValue;
      this.matchDialog.returnValue = '';

      if (action === 'retry-seed') {
        const isRemote = this.lastSnapshot?.telemetry?.clockMode === 'remote';
        this.dismissedOutcome = isRemote
          ? this.matchDialog.dataset['outcome'] === 'victory'
            ? MATCH_STATUS_VICTORY
            : MATCH_STATUS_DEFEAT
          : MATCH_STATUS_ACTIVE;
        this.callbacks.onRestartMatch();
      } else if (action === 'new-seed') {
        this.dismissedOutcome = MATCH_STATUS_ACTIVE;
        this.callbacks.onNewSeedMatch();
      } else if (action === 'rewind-retry') {
        const isRemote = this.lastSnapshot?.telemetry?.clockMode === 'remote';
        this.dismissedOutcome = isRemote
          ? this.matchDialog.dataset['outcome'] === 'victory'
            ? MATCH_STATUS_VICTORY
            : MATCH_STATUS_DEFEAT
          : MATCH_STATUS_ACTIVE;
        const minFloor = isRemote ? 0 : this.lastKnownMinTick;
        const targetTick = Math.max(
          minFloor,
          this.lastKnownTick - HUD_CONFIG.rewindRetryOffsetTicks,
        );
        this.callbacks.onRewindRetry(targetTick);
      } else {
        if (action === 'continue') {
          this.callbacks.onContinueSandbox?.();
        }
        // 'continue' or Escape dismiss: keep modal closed until match resets or rewinds to active
        this.dismissedOutcome =
          this.matchDialog.dataset['outcome'] === 'victory'
            ? MATCH_STATUS_VICTORY
            : MATCH_STATUS_DEFEAT;
      }
    });
  }
}
