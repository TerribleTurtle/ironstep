import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import type { RewindProposalReason } from '@terribleturtles/ironstep/protocol';
import { summarizePylonNetTransport } from '../game/net/roomClient.ts';
import type { PeerLinkState, RoomClientState } from '../game/net/roomClient.ts';
import type { HudSafeInsets } from '../game/render/camera.ts';
import type {
  CanvasToolMode,
  PlacementFeedbackState,
  TileInspectSource,
} from '../game/render/canvasInput.ts';
import {
  CORE_BAR_THEME,
  JUICE_THEME,
  getPlayerSlotTheme,
} from '../game/render/theme.ts';
import {
  SIM_TICK_HZ,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  SIM_TUNING,
  STANDARD_CONFIG,
  WAVE_PHASE_COUNT,
  WAVE_SPAWN_BURSTS,
  getWavePhaseById,
} from '../game/sim/config.ts';
import type {
  MapLayoutId,
  MatchStatus,
  PlaceableBuildingId,
  PresetId,
} from '../game/sim/config.ts';
import {
  formatMatchClock,
  formatWaveBurstForecast,
  isWaveBurstTelegraphed,
} from '../game/sim/hudFormat.ts';
import type { TileInspection } from '../game/sim/inspect.ts';
import { BuildDeckDock } from './BuildDeckDock.ts';
import {
  createButton,
  createEl,
  createMetric,
  formatInt,
  formatRewindReasonLabel,
  formatSafeSpotNotice,
  renderStatCells,
  resolveActiveSafeSpot,
  resolveEffectiveTickBounds,
  resolveHudPlayerName,
  resolveRewindVoteState,
  restoreFocusSafe,
  setAttrIfChanged,
  setDataIfChanged,
  setDisabledIfChanged,
  setTextIfChanged,
  syncRewindVoteButtons,
} from './domUtils.ts';
import { FieldGuideDrawer } from './FieldGuideDrawer.ts';
import { HotbarSpecCard } from './HotbarSpecCard.ts';
import {
  createBuildingIconSvg,
  createTileIconSvg,
  createToolIconSvg,
} from './icons.ts';
import { MatchOverlayDialog } from './MatchOverlayDialog.ts';
import { PlayerMenuPopover } from './PlayerMenuPopover.ts';
import type { PlayerMenuUpdateInput } from './PlayerMenuPopover.ts';
import {
  PreMatchStagingCard,
  computeLobbyCountdownRemainingMs,
} from './PreMatchStagingCard.ts';
import { TimelinePanel } from './TimelinePanel.ts';

const HUD_CONFIG = {
  spawnBatchSmall: 1000,
  spawnBatchMedium: 5000,
  spawnBatchLarge: 10000,
  imminentUrgencyTicks: 10 * SIM_TICK_HZ,
  progressScalePct: 100,
  coreCriticalPct: SIM_TUNING.coreCriticalRatioPct,
} as const;

export interface CoopJoinIntent {
  readonly roomId: string;
  readonly playerCount: number;
  readonly spectator: boolean;
  readonly displayName?: string;
}

export interface DevHudCallbacks {
  readonly onStartMatch: () => void;
  readonly onTogglePause: () => void;
  readonly onLegendOpenChange?: (open: boolean) => void;
  readonly onToggleMute: () => void;
  readonly onToggleShake: () => void;
  readonly onStepOnce: () => void;
  readonly onSelectPreset: (presetId: number) => void;
  readonly onSelectMapLayout?: (layoutId: MapLayoutId) => void;
  readonly onSetSeed?: (seed: number) => void;
  readonly onResetMap: () => void;
  readonly onRestartMatch: () => void;
  readonly onNewSeedMatch: () => void;
  readonly onRewindRetry: (targetTick: number) => void;
  readonly onSpawnUnits: (count: number) => void;
  readonly onClearUnits: () => void;
  readonly onSelectTool: (tool: CanvasToolMode) => void;
  readonly onSelectBuilding: (buildingId: PlaceableBuildingId) => void;
  readonly onCenterCamera: () => void;
  readonly onSeekTick: (targetTick: number) => void;
  readonly onBranchAtTick: (
    targetTick: number,
    reason?: RewindProposalReason,
  ) => void;
  readonly onJumpLive: () => void;
  readonly onContinueSandbox?: () => void;
  readonly onJoinCoopRoom?: (intent: CoopJoinIntent) => void;
  readonly onInviteFriends?: (intent: CoopJoinIntent) => void;
  readonly onLobbyConfigChange?: (input: {
    readonly presetId: PresetId;
    readonly mapLayoutId: MapLayoutId;
    readonly playerCount: number;
    readonly seed: number;
  }) => void;
  readonly onLobbyReadyToggle?: (ready: boolean) => void;
  readonly onLobbyStart?: () => void;
  readonly onReturnToLobby?: () => void;
  readonly onLeaveCoopRoom?: () => void;
  readonly onToggleP2p?: (enabled: boolean) => void;
  readonly onApproveCoopRewind?: () => void;
  readonly onCancelOrDeclineCoopRewind?: () => void;
  readonly onDismissSafeSpot?: (safeSpotId: number) => void;
  readonly onExportBugBundle?: () => void;
  readonly onExportReplay?: () => void;
  readonly onImportReplayBytes?: (bytes: Uint8Array) => void;
}

export interface DevHudSnapshot {
  readonly fps: number;
  readonly backendName: string;
  readonly presetId: number;
  readonly mapLayoutId: MapLayoutId;
  readonly playerCount: number;
  readonly maxUnits: number;
  readonly seed: number;
  readonly activeTool: CanvasToolMode;
  readonly selectedBuildingId: PlaceableBuildingId;
  readonly credits: number;
  readonly reservedCredits?: number;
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
  readonly nextBurstIndex: number;
  readonly muted: boolean;
  readonly shakeEnabled: boolean;
  readonly soloReadyPending: boolean;
  readonly pausedByLegend: boolean;
  readonly rootHash: number;
  readonly telemetry: WorkerTelemetry | null;
  readonly coopState?: RoomClientState;
  readonly p2pEnabled?: boolean;
  readonly peerLinks?: readonly PeerLinkState[];
}

function formatTileInspectionAnnouncement(inspection: TileInspection): string {
  const parts = [
    inspection.title,
    `tile ${inspection.tileX}, ${inspection.tileY}`,
    inspection.statusLabel,
  ];
  if (inspection.hp !== null && inspection.maxHp !== null && inspection.maxHp > 0) {
    parts.push(`HP ${formatInt(inspection.hp)} of ${formatInt(inspection.maxHp)}`);
  }
  if (inspection.resourceNote !== null) {
    parts.push(inspection.resourceNote);
  }
  return parts.join(', ');
}

/**
 * Authored Pylon Fall tactical HUD, live Player Menu popover, Field Guide,
 * Hover Inspector, and collapsible Developer Telemetry drawer:
 * - Streamlined tactical top rail (promoted Wave/Clock/Forecast, Credits, Core, Grid, Kills)
 * - Live Player Menu popover (Co-op, Preset, Retry Seed, New Seed, Replays, Shake, Dev)
 * - Always-visible co-op rewind vote & desync/Safe-Spot notices outside the closed Menu
 * - Grouped Build Deck (`INFRA` / `TURRETS` / `TOOLS`) with Selected Blueprint Spec Strip
 * - Native `<dialog>` Victory / Defeat scorecard modal
 */
export class DevHud {
  private readonly hostElement: HTMLElement;
  private readonly callbacks: DevHudCallbacks;
  private readonly layer: HTMLDivElement;
  private readonly topBar: HTMLElement;

  private readonly backendPill: HTMLSpanElement;
  private readonly statePill: HTMLSpanElement;
  private readonly waveBadge: HTMLSpanElement;
  private readonly waveTimerVal: HTMLSpanElement;
  private readonly waveCountdownVal: HTMLSpanElement;
  private readonly waveProgressFill: HTMLDivElement;
  private readonly placementBadge: HTMLDivElement;
  private readonly relayAlertBanner: HTMLDivElement;
  private readonly errorBanner: HTMLDivElement;

  private readonly coopRewindBar: HTMLDivElement;
  private readonly coopRewindText: HTMLSpanElement;
  private readonly topApproveRewindBtn: HTMLButtonElement;
  private readonly topCancelRewindBtn: HTMLButtonElement;

  private readonly coopAlertBar: HTMLDivElement;
  private readonly coopAlertText: HTMLSpanElement;
  private readonly topSafeSpotBtn: HTMLButtonElement;
  private readonly topDismissSafeSpotBtn: HTMLButtonElement;
  private readonly topBugBundleBtn: HTMLButtonElement;
  private readonly topRejoinCoopBtn: HTMLButtonElement;
  private readonly topReturnSoloBtn: HTMLButtonElement;

  private readonly muteBtn: HTMLButtonElement;
  private readonly legendToggleBtn: HTMLButtonElement;
  private readonly menuToggleBtn: HTMLButtonElement;
  private readonly devDrawer: HTMLElement;
  private readonly coopRosterBar: HTMLElement;

  private readonly portraitNudge: HTMLDivElement;
  private readonly portraitNudgeDismissBtn: HTMLButtonElement;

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
  private readonly tileLiveRegion: HTMLDivElement;

  private readonly fpsVal: HTMLSpanElement;
  private readonly simMsVal: HTMLSpanElement;
  private readonly tickVal: HTMLSpanElement;
  private readonly branchVal: HTMLSpanElement;
  private readonly unitsVal: HTMLSpanElement;
  private readonly creditsVal: HTMLSpanElement;
  private readonly gridVal: HTMLSpanElement;
  private readonly coreVal: HTMLSpanElement;
  private readonly wallsVal: HTMLSpanElement;
  private readonly killsVal: HTMLSpanElement;
  private readonly hashVal: HTMLSpanElement;

  private readonly pauseBtn: HTMLButtonElement;
  private readonly stepBtn: HTMLButtonElement;
  private readonly spawn1kBtn: HTMLButtonElement;
  private readonly spawn5kBtn: HTMLButtonElement;
  private readonly spawn10kBtn: HTMLButtonElement;
  private readonly clearUnitsBtn: HTMLButtonElement;

  private readonly playerMenu: PlayerMenuPopover;
  private readonly timeline: TimelinePanel;
  private readonly stagingCard: PreMatchStagingCard;
  private readonly fieldGuide: FieldGuideDrawer;
  private readonly buildDeck: BuildDeckDock;
  private readonly hotbarCard: HotbarSpecCard;
  private readonly matchOverlay: MatchOverlayDialog;

  private latestSafeSpotTick = -1;
  private latestSafeSpotId = 0;
  private devDrawerOpen = false;
  private devReturnFocusEl: HTMLElement | null = null;
  private lastKnownTick = 0;
  private lastKnownMinTick = 0;
  private lastSnapshot: DevHudSnapshot | null = null;
  private prevWaveProgressTransform = '';
  private prevPauseBtnMode: 'ready' | 'lobby' | 'paused' | 'live' | 'spectator' | null =
    null;
  private prevMuted: boolean | null = null;
  private prevRosterKey = '';
  private lastPlacementPulseSeq = 0;
  private placementBadgeAnimation: Animation | null = null;
  private lastAnnouncedInspectKey = '';
  private relayAlertTimerId: number | null = null;
  private disposed = false;

  public constructor(hostElement: HTMLElement, callbacks: DevHudCallbacks) {
    this.hostElement = hostElement;
    this.callbacks = callbacks;

    this.layer = createEl('div', 'pf-hud-layer');

    // --- Top stack: streamlined tactical rail + collapsible Dev drawer ---
    const topStack = createEl('div', 'pf-top-stack');

    const topBar = createEl('header', 'pf-panel pf-tactical-rail pf-top-bar');
    topBar.setAttribute('aria-label', 'Match status and resources');
    topBar.dataset['matchState'] = 'live';
    this.topBar = topBar;

    const primaryRow = createEl('div', 'pf-row pf-match-row');

    const identityGroup = createEl('div', 'pf-identity-group');
    const brand = createEl('h1', 'pf-brand', 'PYLON FALL');
    brand.setAttribute('translate', 'no');
    this.statePill = createEl('span', 'pf-pill pf-state-pill', 'LIVE');
    this.statePill.dataset['state'] = 'live';
    this.statePill.hidden = true;
    identityGroup.append(brand, this.statePill);

    const waveCluster = createEl('div', 'pf-wave-cluster');
    const waveHeader = createEl('div', 'pf-wave-header');
    const initialPhase = getWavePhaseById(1);
    this.waveBadge = createEl(
      'span',
      'pf-wave-badge',
      `WAVE ${initialPhase.id}/${WAVE_PHASE_COUNT} · ${initialPhase.label.toUpperCase()}`,
    );
    this.waveBadge.dataset['phase'] = initialPhase.key;
    this.waveTimerVal = createEl(
      'span',
      'pf-wave-timer',
      `0:00 / ${formatMatchClock(MATCH_CONFIG.durationTicks)}`,
    );
    this.waveTimerVal.setAttribute('translate', 'no');
    const initialBurst = WAVE_SPAWN_BURSTS[0];
    this.waveCountdownVal = createEl(
      'span',
      'pf-wave-countdown',
      initialBurst !== undefined
        ? formatWaveBurstForecast(initialBurst, initialBurst.triggerTick)
        : `Hold ${formatMatchClock(MATCH_CONFIG.durationTicks)}`,
    );
    this.waveCountdownVal.dataset['urgent'] = 'false';
    this.waveCountdownVal.dataset['urgency'] = 'normal';
    waveHeader.append(this.waveBadge, this.waveTimerVal, this.waveCountdownVal);

    const waveProgress = createEl('div', 'pf-wave-progress');
    waveProgress.setAttribute('aria-hidden', 'true');
    this.waveProgressFill = createEl('div', 'pf-wave-progress-fill');
    this.waveProgressFill.dataset['urgency'] = 'normal';
    waveProgress.appendChild(this.waveProgressFill);
    waveCluster.append(waveHeader, waveProgress);

    const primaryMetrics = createEl('div', 'pf-metrics pf-primary-metrics');
    const creditsM = createMetric('CREDITS', 'pf-metric-credits');
    const coreM = createMetric('CORE', 'pf-metric-core');
    const gridM = createMetric('GRID', 'pf-metric-grid');
    const killsM = createMetric('KILLS', 'pf-metric-kills');

    this.creditsVal = creditsM.value;
    this.coreVal = coreM.value;
    this.gridVal = gridM.value;
    this.gridVal.textContent = 'Ready';
    this.gridVal.dataset['tone'] = 'ok';
    this.killsVal = killsM.value;

    primaryMetrics.append(
      creditsM.root,
      coreM.root,
      gridM.root,
      killsM.root,
    );

    const topActions = createEl('div', 'pf-btn-group pf-top-actions');
    this.pauseBtn = createButton(
      'Pause',
      'pf-btn-accent pf-pause-btn',
      'Pause / Resume (Space)',
    );
    this.legendToggleBtn = createButton(
      'Legend',
      'pf-legend-toggle',
      'Toggle field guide for ore nodes, terrain, enemies & power states (L)',
    );
    this.legendToggleBtn.prepend(createToolIconSvg('legend', 15));
    this.legendToggleBtn.setAttribute('aria-expanded', 'false');
    this.legendToggleBtn.setAttribute('aria-controls', 'pf-legend-drawer');

    this.muteBtn = createButton(
      'Mute',
      'pf-btn-mute',
      'Toggle procedural audio mute (M)',
    );
    this.muteBtn.setAttribute('aria-pressed', 'false');

    this.menuToggleBtn = createButton(
      'Menu',
      'pf-menu-toggle',
      'Open game menu: Co-op, arena presets, seed restart, replays, shake & developer tools',
    );
    this.menuToggleBtn.setAttribute('popovertarget', 'pf-player-menu');
    this.menuToggleBtn.setAttribute('aria-expanded', 'false');
    this.menuToggleBtn.setAttribute('aria-controls', 'pf-player-menu');

    // --- Live Player Menu Popover (placed immediately after trigger; decoupled from Dev Drawer) ---
    this.playerMenu = new PlayerMenuPopover({
      toggleBtn: this.menuToggleBtn,
      onSelectPreset: (presetId) => this.callbacks.onSelectPreset(presetId),
      onSelectMapLayout: (layoutId) => this.callbacks.onSelectMapLayout?.(layoutId),
      onRestartMatch: () => this.callbacks.onRestartMatch(),
      onResetMap: () => this.callbacks.onResetMap(),
      onJoinCoopRoom: (intent) => this.callbacks.onJoinCoopRoom?.(intent),
      onLeaveCoopRoom: () => this.callbacks.onLeaveCoopRoom?.(),
      onToggleP2p: (enabled) => this.callbacks.onToggleP2p?.(enabled),
      onApproveCoopRewind: () => this.callbacks.onApproveCoopRewind?.(),
      onCancelOrDeclineCoopRewind: () => this.callbacks.onCancelOrDeclineCoopRewind?.(),
      onTriggerSafeSpot: () => this.triggerSafeSpotRewind(),
      onExportBugBundle: () => this.callbacks.onExportBugBundle?.(),
      onExportReplay: () => this.callbacks.onExportReplay?.(),
      onImportReplay: () => this.triggerImportReplay(),
      onToggleShake: () => this.callbacks.onToggleShake(),
      onToggleDevDrawer: () => {
        const nextOpen = !this.devDrawerOpen;
        this.setDevDrawerOpen(nextOpen);
        return nextOpen;
      },
      getLatestInput: () => this.buildPlayerMenuInput(),
    });

    topActions.append(
      this.pauseBtn,
      this.legendToggleBtn,
      this.muteBtn,
      this.menuToggleBtn,
      this.playerMenu.root,
    );

    primaryRow.append(identityGroup, waveCluster, primaryMetrics, topActions);

    // Always-visible co-op rewind vote notice outside closed Menu
    this.coopRewindBar = createEl('div', 'pf-coop-rewind-bar');
    this.coopRewindBar.setAttribute('role', 'status');
    this.coopRewindBar.setAttribute('aria-live', 'polite');
    this.coopRewindBar.hidden = true;
    this.coopRewindText = createEl('span', 'pf-coop-alert-text', '');
    const coopRewindActions = createEl('div', 'pf-coop-alert-actions');
    this.topApproveRewindBtn = createButton(
      'Approve Rewind',
      'pf-btn-sm pf-btn-warn',
      'Approve teammate rewind vote',
    );
    this.topCancelRewindBtn = createButton(
      'Decline',
      'pf-btn-sm',
      'Cancel or decline active rewind proposal',
    );
    coopRewindActions.append(this.topApproveRewindBtn, this.topCancelRewindBtn);
    this.coopRewindBar.append(this.coopRewindText, coopRewindActions);

    // Always-visible co-op desync / Safe-Spot notice outside closed Menu
    this.coopAlertBar = createEl('div', 'pf-coop-alert-bar');
    this.coopAlertBar.setAttribute('role', 'status');
    this.coopAlertBar.setAttribute('aria-live', 'polite');
    this.coopAlertBar.dataset['tone'] = 'warn';
    this.coopAlertBar.hidden = true;
    this.coopAlertText = createEl('span', 'pf-coop-alert-text', '');
    const coopAlertActions = createEl('div', 'pf-coop-alert-actions');
    this.topSafeSpotBtn = createButton(
      'Safe-Spot Rewind',
      'pf-btn-sm pf-btn-warn',
      'Propose rewind to latest teammate disconnect Safe-Spot tick',
    );
    this.topSafeSpotBtn.hidden = true;
    this.topDismissSafeSpotBtn = createButton(
      'Dismiss',
      'pf-btn-sm',
      'Dismiss this disconnect Safe-Spot checkpoint for the team',
    );
    this.topDismissSafeSpotBtn.hidden = true;
    this.topBugBundleBtn = createButton(
      'Export Bug Bundle',
      'pf-btn-sm pf-btn-danger',
      'Download 0..T command stream + subsystem hashes diagnostic JSON',
    );
    this.topBugBundleBtn.hidden = true;
    this.topRejoinCoopBtn = createButton(
      'Rejoin Room',
      'pf-btn-sm pf-btn-accent',
      'Reconnect to the disconnected Co-op room',
    );
    this.topRejoinCoopBtn.hidden = true;
    this.topReturnSoloBtn = createButton(
      'Return to Solo',
      'pf-btn-sm',
      'Exit disconnected Co-op session and start a local Solo match',
    );
    this.topReturnSoloBtn.hidden = true;
    coopAlertActions.append(
      this.topSafeSpotBtn,
      this.topDismissSafeSpotBtn,
      this.topBugBundleBtn,
      this.topRejoinCoopBtn,
      this.topReturnSoloBtn,
    );
    this.coopAlertBar.append(this.coopAlertText, coopAlertActions);

    this.errorBanner = createEl('div', 'pf-error-banner');
    this.errorBanner.setAttribute('role', 'alert');

    this.relayAlertBanner = createEl('div', 'pf-relay-alert', 'RELAY SEVERED!');
    this.relayAlertBanner.setAttribute('role', 'status');
    this.relayAlertBanner.setAttribute('aria-live', 'polite');
    this.relayAlertBanner.setAttribute('aria-atomic', 'true');
    this.relayAlertBanner.dataset['visible'] = 'false';

    topBar.append(
      primaryRow,
      this.coopRewindBar,
      this.coopAlertBar,
      this.errorBanner,
    );

    // --- Toggleable Developer Telemetry, Sandbox Controls & Rewind Drawer ---
    this.devDrawer = createEl('section', 'pf-panel pf-dev-drawer');
    this.devDrawer.id = 'pf-dev-drawer';
    this.devDrawer.dataset['open'] = 'false';
    this.devDrawer.setAttribute(
      'aria-label',
      'Developer telemetry, sandbox controls and timeline',
    );

    const devMetricsRow = createEl('div', 'pf-row');
    this.backendPill = createEl('span', 'pf-pill pf-backend-pill', 'INIT');
    this.backendPill.setAttribute('translate', 'no');
    const devMetrics = createEl('div', 'pf-metrics pf-dev-metrics');
    const fpsM = createMetric('FPS');
    const simM = createMetric('SIM');
    const tickM = createMetric('TICK');
    const branchM = createMetric('BRANCH');
    const unitsM = createMetric('UNITS');
    const wallsM = createMetric('WALLS');
    const hashM = createMetric('HASH');

    this.fpsVal = fpsM.value;
    this.simMsVal = simM.value;
    this.tickVal = tickM.value;
    this.branchVal = branchM.value;
    this.branchVal.setAttribute('translate', 'no');
    this.unitsVal = unitsM.value;
    this.wallsVal = wallsM.value;
    this.hashVal = hashM.value;
    this.hashVal.setAttribute('translate', 'no');

    devMetrics.append(
      fpsM.root,
      simM.root,
      tickM.root,
      branchM.root,
      unitsM.root,
      wallsM.root,
      hashM.root,
    );
    devMetricsRow.append(this.backendPill, devMetrics);

    const devControlsRow = createEl('div', 'pf-row');

    const stepGroup = createEl('div', 'pf-btn-group');
    this.stepBtn = createButton('Step +1', undefined, 'Advance 1 deterministic tick (50 ms)');
    stepGroup.appendChild(this.stepBtn);

    const spawnGroup = createEl('div', 'pf-btn-group');
    this.spawn1kBtn = createButton(
      '+1k',
      undefined,
      `Spawn ${formatInt(HUD_CONFIG.spawnBatchSmall)} mixed enemies around perimeter`,
    );
    this.spawn5kBtn = createButton(
      '+5k',
      'pf-btn-warn',
      `Spawn ${formatInt(HUD_CONFIG.spawnBatchMedium)} mixed enemies around perimeter`,
    );
    this.spawn10kBtn = createButton(
      '+10k',
      'pf-btn-warn',
      `Spawn ${formatInt(HUD_CONFIG.spawnBatchLarge)} mixed enemies around perimeter`,
    );
    this.clearUnitsBtn = createButton('Clear', 'pf-btn-danger', 'Clear all active enemies');
    spawnGroup.append(this.spawn1kBtn, this.spawn5kBtn, this.spawn10kBtn, this.clearUnitsBtn);

    devControlsRow.append(stepGroup, createEl('span', 'pf-divider'), spawnGroup);

    // --- Compact Subrail: Co-op Player Roster + Slim Expandable Player Timeline Pill ---
    this.coopRosterBar = createEl('aside', 'pf-panel pf-coop-roster');
    this.coopRosterBar.setAttribute('aria-label', 'Co-op team roster');
    this.coopRosterBar.hidden = true;

    this.timeline = new TimelinePanel({
      onSeekTick: (targetTick) => this.callbacks.onSeekTick(targetTick),
      onBranchAtTick: (targetTick, reason) =>
        this.callbacks.onBranchAtTick(targetTick, reason),
      onJumpLive: () => this.callbacks.onJumpLive(),
      onExportReplay: () => this.callbacks.onExportReplay?.(),
      onImportReplay: () => this.triggerImportReplay(),
    });

    const topSubrail = createEl('div', 'pf-top-subrail');
    topSubrail.append(this.coopRosterBar, this.timeline.pillBtn);

    // Dismissible portrait-orientation nudge (CSS shows only on narrow coarse portrait screens)
    this.portraitNudge = createEl('div', 'pf-portrait-nudge');
    this.portraitNudge.setAttribute('role', 'status');
    this.portraitNudge.dataset['dismissed'] = 'false';
    const portraitNudgeText = createEl(
      'span',
      'pf-portrait-nudge-text',
      'Rotate to landscape for the widest tactical view.',
    );
    this.portraitNudgeDismissBtn = createButton(
      'Dismiss',
      'pf-btn-sm pf-portrait-nudge-dismiss',
      'Dismiss portrait orientation suggestion',
    );
    this.portraitNudgeDismissBtn.setAttribute(
      'aria-label',
      'Dismiss portrait orientation suggestion',
    );
    this.portraitNudge.append(portraitNudgeText, this.portraitNudgeDismissBtn);

    this.devDrawer.append(devMetricsRow, devControlsRow);
    topStack.append(
      topBar,
      this.portraitNudge,
      topSubrail,
      this.timeline.panel,
      this.devDrawer,
      this.relayAlertBanner,
    );

    // --- Centered Upper-Center Solo / Co-op Pre-Match Staging Card ---
    this.stagingCard = new PreMatchStagingCard({
      onStartMatch: () => this.callbacks.onStartMatch(),
      onSelectPreset: (presetId) => this.callbacks.onSelectPreset(presetId),
      onSelectMapLayout: (layoutId) => this.callbacks.onSelectMapLayout?.(layoutId),
      onSetSeed: (seed) => this.callbacks.onSetSeed?.(seed),
      onResetMap: () => this.callbacks.onResetMap(),
      prepareInviteRoom: () => this.playerMenu.ensureCoopRoomDraft(),
      getFallbackRoomId: () => this.playerMenu.getCoopRoomDraft(),
      onInviteFriends: (roomId) => {
        const intent = this.playerMenu.buildCoopJoinIntent(roomId, false);
        if (this.callbacks.onInviteFriends !== undefined) {
          this.callbacks.onInviteFriends(intent);
        } else {
          this.callbacks.onJoinCoopRoom?.(intent);
        }
      },
      onOpenRoomJoin: () => this.playerMenu.openForRoomJoin(),
      onLeaveSquad: () => {
        this.playerMenu.rollCoopRoomDraft();
        this.callbacks.onLeaveCoopRoom?.();
      },
      onLobbyConfigChange: (config) => this.callbacks.onLobbyConfigChange?.(config),
      onLobbyReadyToggle: (ready) => this.callbacks.onLobbyReadyToggle?.(ready),
      onLobbyStart: () => this.callbacks.onLobbyStart?.(),
      onToggleP2p: (enabled) => this.callbacks.onToggleP2p?.(enabled),
      onCountdownTick: (remMs) => {
        setTextIfChanged(
          this.statePill,
          remMs > 0 ? `LAUNCH ${Math.max(1, Math.ceil(remMs / 1000))}s` : 'LOBBY',
        );
      },
    });

    // --- Toggleable Non-Colliding 2-Column Field Guide / Map Legend Drawer ---
    this.fieldGuide = new FieldGuideDrawer({
      toggleBtn: this.legendToggleBtn,
      onBeforeOpen: () => {
        this.stagingCard.hide();
      },
      onOpenChange: (open) => {
        this.callbacks.onLegendOpenChange?.(open);
      },
    });

    // --- Contextual Bottom-Right Hover Inspector Card (inline readout) ---
    this.inspectorCard = createEl('aside', 'pf-panel pf-inspector');
    this.inspectorCard.dataset['visible'] = 'false';
    this.inspectorCard.setAttribute('aria-label', 'Hovered tile inspector');
    const inspHeader = createEl('div', 'pf-inspector-header');
    this.inspectorIconSlot = createEl('span', 'pf-inspector-icon');
    const inspTitles = createEl('div', 'pf-inspector-titles');
    const inspTitleRow = createEl('div', 'pf-inspector-title-row');
    this.inspectorTitle = createEl('h2', 'pf-inspector-title', '');
    this.inspectorCoords = createEl('span', 'pf-inspector-coords', '');
    this.inspectorCoords.setAttribute('translate', 'no');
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

    // --- Bottom stack: non-blocking placement reason badge + Build Deck ---
    const bottomStack = createEl('div', 'pf-bottom-stack');

    this.placementBadge = createEl('div', 'pf-placement-badge');
    this.placementBadge.setAttribute('role', 'status');
    this.placementBadge.setAttribute('aria-live', 'polite');
    this.placementBadge.setAttribute('aria-atomic', 'true');
    this.placementBadge.dataset['visible'] = 'false';
    this.placementBadge.dataset['tone'] = 'error';

    this.tileLiveRegion = createEl('div', 'pf-sr-only');
    this.tileLiveRegion.id = 'pf-tile-live';
    this.tileLiveRegion.setAttribute('role', 'status');
    this.tileLiveRegion.setAttribute('aria-live', 'polite');
    this.tileLiveRegion.setAttribute('aria-atomic', 'true');

    // --- Anchored Hotbar Hover/Focus Spec Card ---
    this.hotbarCard = new HotbarSpecCard({
      getEffectiveCredits: () => {
        const snap = this.lastSnapshot;
        const reservedCredits = Math.max(0, Math.trunc(snap?.reservedCredits ?? 0));
        return Math.max(
          0,
          (snap?.credits ?? STANDARD_CONFIG.startingCredits) - reservedCredits,
        );
      },
      isBlocked: () => this.disposed || this.matchOverlay.isOpen(),
    });

    // --- Grouped Build Deck Dock & Controls Popover ---
    this.buildDeck = new BuildDeckDock({
      hotbarCard: this.hotbarCard,
      onSelectTool: (tool) => this.callbacks.onSelectTool(tool),
      onSelectBuilding: (buildingId) => this.callbacks.onSelectBuilding(buildingId),
      onCenterCamera: () => this.callbacks.onCenterCamera(),
    });
    bottomStack.append(this.placementBadge, this.buildDeck.root);

    // --- Native Modal <dialog> for Victory / Defeat Flow ---
    this.matchOverlay = new MatchOverlayDialog({
      onRestartMatch: () => this.callbacks.onRestartMatch(),
      onNewSeedMatch: () => this.callbacks.onNewSeedMatch(),
      onRewindRetry: (targetTick) => this.callbacks.onRewindRetry(targetTick),
      onContinueSandbox: () => this.callbacks.onContinueSandbox?.(),
      onReturnToLobby: () => this.callbacks.onReturnToLobby?.(),
      onBeforeShowModal: () => {
        this.hotbarCard.hide();
        if (this.fieldGuide.isOpen()) {
          this.fieldGuide.setOpen(false);
        }
        this.playerMenu.hide();
        this.buildDeck.hideControlsPopover();
      },
      getRewindContext: () => ({
        isRemote: this.lastSnapshot?.telemetry?.clockMode === 'remote',
        lastKnownTick: this.lastKnownTick,
        lastKnownMinTick: this.lastKnownMinTick,
      }),
    });

    this.layer.append(
      topStack,
      this.stagingCard.root,
      this.fieldGuide.root,
      this.inspectorCard,
      bottomStack,
      this.hotbarCard.root,
      this.tileLiveRegion,
      this.buildDeck.unaffordableHintEl,
      this.buildDeck.controlsPopover,
      this.matchOverlay.root,
    );
    this.hostElement.appendChild(this.layer);
    this.bindEvents();
  }

  public getHudSafeInsets(): HudSafeInsets {
    const hostRect = this.hostElement.getBoundingClientRect();
    const stageHeight = hostRect.height || window.innerHeight;
    const topRect = this.topBar.getBoundingClientRect();
    const bottomRect = this.buildDeck.root.getBoundingClientRect();
    const top =
      topRect.height > 0
        ? Math.max(0, Math.ceil(topRect.bottom - hostRect.top) + 4)
        : 0;
    const bottom =
      bottomRect.height > 0
        ? Math.max(0, Math.ceil(hostRect.top + stageHeight - bottomRect.top) + 4)
        : 0;
    if (top > 0) {
      this.layer.style.setProperty('--pf-top-clearance', `${top}px`);
    }
    if (bottom > 0) {
      this.layer.style.setProperty('--pf-dock-clearance', `${bottom + 14}px`);
    }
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
    observer.observe(this.buildDeck.root);
    return () => {
      observer.disconnect();
    };
  }

  public isMenuPopoverOpen(): boolean {
    return this.playerMenu.isOpen();
  }

  public setCoopRoomDraft(roomId: string): void {
    this.playerMenu.setCoopRoomDraft(roomId);
  }

  public setCoopSpectatorDraft(spectator: boolean): void {
    this.playerMenu.setCoopSpectatorDraft(spectator);
  }

  public buildCoopJoinIntent(
    overrideRoomId?: string,
    overrideSpectator?: boolean,
  ): CoopJoinIntent {
    return this.playerMenu.buildCoopJoinIntent(overrideRoomId, overrideSpectator);
  }

  public isAnyPopoverOpen(): boolean {
    return this.playerMenu.isOpen() || this.buildDeck.isControlsPopoverOpen();
  }

  public isLegendDrawerOpen(): boolean {
    return this.fieldGuide.isOpen();
  }

  public setLegendDrawerOpen(open: boolean): void {
    this.fieldGuide.setOpen(open);
  }

  public toggleLegendDrawer(): void {
    this.fieldGuide.toggle();
  }

  public isDevDrawerOpen(): boolean {
    return this.devDrawerOpen;
  }

  public setDevDrawerOpen(open: boolean): void {
    if (this.devDrawerOpen === open) {
      return;
    }
    if (open) {
      this.devReturnFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.devDrawerOpen = true;
      this.devDrawer.dataset['open'] = 'true';
      this.playerMenu.setDevDrawerExpanded(true);
      if (this.lastSnapshot !== null) {
        this.updateDevDrawer(this.lastSnapshot);
      }
      return;
    }

    this.devDrawerOpen = false;
    this.devDrawer.dataset['open'] = 'false';
    this.playerMenu.setDevDrawerExpanded(false);
    const returnTarget = this.devReturnFocusEl;
    this.devReturnFocusEl = null;
    restoreFocusSafe(returnTarget, this.devDrawer);
  }

  public toggleDevDrawer(): void {
    this.setDevDrawerOpen(!this.devDrawerOpen);
  }

  public isTimelineOpen(): boolean {
    return this.timeline.isOpen();
  }

  public setTimelineOpen(open: boolean): void {
    this.timeline.setOpen(open);
  }

  public toggleTimelinePanel(): void {
    this.timeline.toggle();
  }

  public clearTimelineBookmarks(): void {
    this.timeline.clearBookmarks();
  }

  public isHotbarCardVisible(): boolean {
    return this.hotbarCard.isVisible();
  }

  public hideHotbarCard(): void {
    this.hotbarCard.hide();
  }

  public isMatchDialogOpen(): boolean {
    return this.matchOverlay.isOpen();
  }

  public resetMatchOverlay(): void {
    this.matchOverlay.reset();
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
    this.errorBanner.textContent = message;
    this.errorBanner.dataset['visible'] = 'true';
  }

  public setTileInspection(
    inspection: TileInspection | null,
    source: TileInspectSource = 'pointer',
  ): void {
    if (this.disposed) return;
    if (inspection === null || this.matchOverlay.isOpen()) {
      setDataIfChanged(this.inspectorCard, 'visible', 'false');
      if (inspection === null) {
        this.lastAnnouncedInspectKey = '';
        setTextIfChanged(this.tileLiveRegion, '');
      }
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
        `${formatInt(inspection.hp)} / ${formatInt(inspection.maxHp)}`,
      );
      this.inspectorHpFill.style.transform = `scaleX(${ratio.toFixed(3)})`;
      const hpTone =
        ratio <= CORE_BAR_THEME.criticalRatio
          ? 'danger'
          : ratio <= CORE_BAR_THEME.warnRatio
            ? 'warn'
            : 'ok';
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

    renderStatCells(this.inspectorStats, inspection.stats);
    setTextIfChanged(this.inspectorDesc, inspection.description);
    setDataIfChanged(this.inspectorCard, 'visible', 'true');

    if (source === 'keyboard') {
      const announceKey = `${inspection.tileX}|${inspection.tileY}|${inspection.subjectKind}|${inspection.buildingId}|${inspection.tileId}|${inspection.statusLabel}`;
      if (announceKey !== this.lastAnnouncedInspectKey) {
        this.lastAnnouncedInspectKey = announceKey;
        setTextIfChanged(
          this.tileLiveRegion,
          formatTileInspectionAnnouncement(inspection),
        );
      }
    }
  }

  public setPlacementFeedback(feedback: PlacementFeedbackState | null): void {
    if (this.disposed) return;
    if (feedback === null || feedback.message.length === 0 || this.matchOverlay.isOpen()) {
      setDataIfChanged(this.placementBadge, 'visible', 'false');
      setTextIfChanged(this.placementBadge, '');
      if (this.placementBadgeAnimation !== null) {
        this.placementBadgeAnimation.cancel();
        this.placementBadgeAnimation = null;
      }
      return;
    }
    setTextIfChanged(this.placementBadge, feedback.message);
    setDataIfChanged(this.placementBadge, 'tone', feedback.tone);
    setDataIfChanged(this.placementBadge, 'visible', 'true');

    if (feedback.pulseSeq !== this.lastPlacementPulseSeq) {
      this.lastPlacementPulseSeq = feedback.pulseSeq;
      const reducedMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reducedMotion && typeof this.placementBadge.animate === 'function') {
        this.placementBadgeAnimation?.cancel();
        this.placementBadgeAnimation = this.placementBadge.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(1.06)', offset: 0.35 },
            { transform: 'scale(1)' },
          ],
          {
            duration: 240,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          },
        );
      }
    }
  }

  public update(snapshot: DevHudSnapshot): void {
    if (this.disposed) return;
    this.lastSnapshot = snapshot;

    const tel = snapshot.telemetry;
    const tick = tel?.tick ?? 0;
    const { isRemote, minTick, maxTick, effectiveMax } = resolveEffectiveTickBounds(tel);
    const paused = tel?.paused ?? snapshot.soloReadyPending;
    const isRewound = tick < maxTick;

    this.lastKnownTick = tick;
    this.lastKnownMinTick = minTick;

    setTextIfChanged(this.backendPill, snapshot.backendName);

    const topCoop = snapshot.coopState;
    const isCoopConnected = topCoop?.phase === 'connected';
    const isSpectating = isCoopConnected && topCoop?.role === 'spectator';
    const isCoopLobby = isCoopConnected && topCoop?.lobby.inLobby === true;

    const isReadyGate =
      !isCoopConnected &&
      snapshot.soloReadyPending &&
      paused &&
      tick === 0 &&
      !isRewound &&
      snapshot.matchStatus === MATCH_STATUS_ACTIVE;
    const activeUnits = tel?.activeUnits ?? 0;

    let stateText: string;
    let stateKey: string;
    if (snapshot.matchStatus === MATCH_STATUS_VICTORY) {
      stateText = 'VICTORY';
      stateKey = 'victory';
    } else if (snapshot.matchStatus === MATCH_STATUS_DEFEAT) {
      stateText = 'DEFEAT';
      stateKey = 'defeat';
    } else if (isCoopLobby && topCoop !== undefined) {
      const remMs = computeLobbyCountdownRemainingMs(topCoop.lobby);
      stateText =
        remMs > 0 ? `LAUNCH ${Math.max(1, Math.ceil(remMs / 1000))}s` : 'LOBBY';
      stateKey = 'ready';
    } else if (isRewound) {
      stateText = paused ? 'REWIND · PAUSED' : 'REPLAY';
      stateKey = 'rewind';
    } else if (isReadyGate) {
      stateText = 'READY';
      stateKey = 'ready';
    } else if (paused) {
      stateText =
        isCoopConnected && topCoop !== undefined && topCoop.pausedBySlot >= 1
          ? `Paused by ${resolveHudPlayerName(topCoop, topCoop.pausedBySlot)}`
          : 'PAUSED';
      stateKey = 'paused';
    } else if (activeUnits > 0) {
      stateText = 'COMBAT';
      stateKey = 'combat';
    } else {
      stateText = 'LIVE';
      stateKey = 'live';
    }
    setDataIfChanged(this.topBar, 'matchState', stateKey);
    setTextIfChanged(this.statePill, stateText);
    setDataIfChanged(this.statePill, 'state', stateKey);
    const hideLivePill = stateKey === 'live';
    if (this.statePill.hidden !== hideLivePill) {
      this.statePill.hidden = hideLivePill;
    }

    const showReadyCard =
      (isReadyGate || isCoopLobby) &&
      !this.fieldGuide.isOpen() &&
      !this.matchOverlay.isOpen();
    this.stagingCard.update({
      visible: showReadyCard,
      isCoopLobby,
      seed: snapshot.seed,
      presetId: snapshot.presetId,
      mapLayoutId: snapshot.mapLayoutId,
      coopState: topCoop,
      p2pEnabled: snapshot.p2pEnabled ?? false,
      peerLinks: snapshot.peerLinks ?? [],
    });

    this.timeline.update({
      seed: snapshot.seed,
      telemetry: tel,
      coopState: topCoop,
    });
    this.fieldGuide.setPausedIndicator(snapshot.pausedByLegend);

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
    let countdownUrgency: 'normal' | 'warn' | 'imminent' = 'normal';
    if (snapshot.matchStatus === MATCH_STATUS_VICTORY) {
      countdownText = 'Core Held!';
    } else if (snapshot.matchStatus === MATCH_STATUS_DEFEAT) {
      countdownText = 'Core Breached';
    } else if (snapshot.nextBurstIndex >= 0) {
      const nextBurst = WAVE_SPAWN_BURSTS[snapshot.nextBurstIndex];
      if (nextBurst !== undefined) {
        const ticksRemaining = Math.max(0, nextBurst.triggerTick - tick);
        countdownText = formatWaveBurstForecast(
          nextBurst,
          ticksRemaining,
          snapshot.playerCount,
        );
        countdownUrgent = isWaveBurstTelegraphed(nextBurst, tick);
        if (countdownUrgent) {
          countdownUrgency =
            ticksRemaining <= HUD_CONFIG.imminentUrgencyTicks ? 'imminent' : 'warn';
        }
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
    setDataIfChanged(this.waveCountdownVal, 'urgency', countdownUrgency);
    setDataIfChanged(this.waveProgressFill, 'urgency', countdownUrgency);
    setDataIfChanged(this.topBar, 'urgency', countdownUrgency);

    const totalPowerNodes =
      snapshot.poweredBuildings +
      snapshot.drainingBuildings +
      snapshot.unpoweredBuildings;
    const powerSuffix =
      snapshot.drainingBuildings > 0
        ? ` (${formatInt(snapshot.drainingBuildings)} drain)`
        : snapshot.unpoweredBuildings > 0
          ? ` (${formatInt(snapshot.unpoweredBuildings)} off)`
          : '';
    const gridText =
      totalPowerNodes === 0
        ? 'Ready'
        : `${formatInt(snapshot.poweredBuildings)}/${formatInt(totalPowerNodes)}${powerSuffix}`;
    const gridTone =
      snapshot.unpoweredBuildings > 0
        ? 'danger'
        : snapshot.drainingBuildings > 0
          ? 'warn'
          : 'ok';

    const reservedCredits = Math.max(0, Math.trunc(snapshot.reservedCredits ?? 0));
    const availableAfterPlan = snapshot.credits - reservedCredits;
    const effectiveCredits = Math.max(0, availableAfterPlan);
    const creditsText =
      reservedCredits > 0
        ? availableAfterPlan >= 0
          ? `${formatInt(snapshot.credits)} (-${formatInt(reservedCredits)} plan · ${formatInt(availableAfterPlan)} left)`
          : `${formatInt(snapshot.credits)} (-${formatInt(reservedCredits)} plan · over ${formatInt(-availableAfterPlan)})`
        : `${formatInt(snapshot.credits)} (+${formatInt(snapshot.incomePerSec)}/s)`;
    setTextIfChanged(this.creditsVal, creditsText);
    setDataIfChanged(
      this.creditsVal,
      'tone',
      reservedCredits > 0 && availableAfterPlan < 0 ? 'warn' : '',
    );
    setTextIfChanged(this.gridVal, gridText);
    setDataIfChanged(this.gridVal, 'tone', gridTone);
    setTextIfChanged(
      this.coreVal,
      `${formatInt(snapshot.coreHp)}/${formatInt(snapshot.coreMaxHp)}`,
    );
    const coreCritical =
      snapshot.coreMaxHp > 0 &&
      snapshot.coreHp * HUD_CONFIG.progressScalePct <=
        snapshot.coreMaxHp * HUD_CONFIG.coreCriticalPct;
    setDataIfChanged(this.coreVal, 'critical', coreCritical ? 'true' : 'false');
    setTextIfChanged(this.killsVal, formatInt(snapshot.totalKilled));

    // Dynamic action button label ("Start (Space)" <-> "Lobby" <-> "Pause" <-> "Play (Space)" <-> "Spectating")
    const nextPauseBtnMode: 'ready' | 'lobby' | 'paused' | 'live' | 'spectator' =
      isSpectating
        ? 'spectator'
        : isCoopLobby
          ? 'lobby'
          : isReadyGate
            ? 'ready'
            : paused
              ? 'paused'
              : 'live';
    setDisabledIfChanged(this.pauseBtn, isSpectating || isCoopLobby);
    if (nextPauseBtnMode !== this.prevPauseBtnMode) {
      this.prevPauseBtnMode = nextPauseBtnMode;
      this.pauseBtn.textContent =
        nextPauseBtnMode === 'spectator'
          ? 'Spectating'
          : nextPauseBtnMode === 'lobby'
            ? 'Lobby'
            : nextPauseBtnMode === 'ready'
              ? 'Start (Space)'
              : nextPauseBtnMode === 'paused'
                ? 'Play (Space)'
                : 'Pause';
      this.pauseBtn.title =
        nextPauseBtnMode === 'spectator'
          ? 'Spectator mode is read-only'
          : nextPauseBtnMode === 'lobby'
            ? 'Use Ready or Launch Now in the Co-op Lobby card to start'
            : nextPauseBtnMode === 'ready'
              ? 'Start wave timer (Space)'
              : nextPauseBtnMode === 'paused'
                ? 'Resume simulation (Space)'
                : 'Pause simulation (Space)';
      setDataIfChanged(
        this.pauseBtn,
        'paused',
        nextPauseBtnMode === 'ready' ||
          nextPauseBtnMode === 'lobby' ||
          nextPauseBtnMode === 'paused'
          ? 'true'
          : 'false',
      );
    }

    if (snapshot.muted !== this.prevMuted) {
      this.prevMuted = snapshot.muted;
      setAttrIfChanged(this.muteBtn, 'aria-pressed', snapshot.muted ? 'true' : 'false');
      this.muteBtn.title = snapshot.muted
        ? 'Unmute procedural audio (M)'
        : 'Mute procedural audio (M)';
    }

    this.playerMenu.syncShake(snapshot.shakeEnabled);

    this.buildDeck.update({
      activeTool: snapshot.activeTool,
      selectedBuildingId: snapshot.selectedBuildingId,
      effectiveCredits,
      isSpectating,
    });

    // Compact Subrail Co-op Player Roster
    this.updateCoopRosterBar(
      topCoop,
      snapshot.p2pEnabled ?? false,
      snapshot.peerLinks ?? [],
    );

    // Always-visible top-rail co-op controls (rewind vote + desync / Safe-Spot alerts)
    const topProposal = topCoop?.rewindProposal ?? null;
    if (topCoop !== undefined && isCoopConnected && topProposal !== null) {
      const proposerName = resolveHudPlayerName(topCoop, topProposal.proposerSlot);
      const reasonLabel = formatRewindReasonLabel(topProposal.reason);
      const voteState = resolveRewindVoteState(topCoop, topProposal);
      const declineSuffix =
        voteState.declinedCount > 0 ? ` · ${voteState.declinedCount} declined` : '';

      this.coopRewindBar.hidden = false;
      setTextIfChanged(
        this.coopRewindText,
        `${proposerName} requested rewind to ${formatMatchClock(topProposal.targetTick)} (${reasonLabel}) · ${voteState.votedCount}/${topProposal.votesRequired} votes${declineSuffix} · lands paused.`,
      );

      if (topCoop.role === 'spectator') {
        this.topApproveRewindBtn.hidden = true;
        this.topCancelRewindBtn.hidden = true;
      } else {
        syncRewindVoteButtons(
          this.topApproveRewindBtn,
          this.topCancelRewindBtn,
          voteState,
        );
        if (!voteState.localVoted && !voteState.localDeclined && this.matchOverlay.isOpen()) {
          this.matchOverlay.dismissForOutcome(snapshot.matchStatus);
        }
      }
    } else if (!this.coopRewindBar.hidden) {
      this.coopRewindBar.hidden = true;
    }

    const activeSafeSpot = resolveActiveSafeSpot(topCoop, effectiveMax);
    const desyncAlert = topCoop?.desyncAlert ?? null;

    if (activeSafeSpot !== null) {
      this.latestSafeSpotTick = activeSafeSpot.tick;
      this.latestSafeSpotId = activeSafeSpot.id;
    } else {
      this.latestSafeSpotTick = -1;
      this.latestSafeSpotId = 0;
    }

    const isDisconnectedRemote =
      topCoop !== undefined && topCoop.phase === 'error' && isRemote;

    if (desyncAlert !== null && topCoop !== undefined) {
      this.coopAlertBar.hidden = false;
      setDataIfChanged(this.coopAlertBar, 'tone', 'danger');
      setTextIfChanged(
        this.coopAlertText,
        isDisconnectedRemote
          ? `Co-op desync at ${formatMatchClock(desyncAlert.tick)} (${topCoop.lastError ?? 'connection lost'}).`
          : `Co-op desync detected at ${formatMatchClock(desyncAlert.tick)} — rewind required to resume.`,
      );
      this.topBugBundleBtn.hidden = false;
      this.topSafeSpotBtn.hidden = activeSafeSpot === null;
      this.topDismissSafeSpotBtn.hidden = true;
      this.topRejoinCoopBtn.hidden = !isDisconnectedRemote || topCoop.roomId === null;
      this.topReturnSoloBtn.hidden = !isDisconnectedRemote;
      if (activeSafeSpot !== null) {
        setTextIfChanged(
          this.topSafeSpotBtn,
          `Safe-Spot (${formatMatchClock(activeSafeSpot.tick)})`,
        );
      }
    } else if (isDisconnectedRemote && topCoop !== undefined) {
      this.coopAlertBar.hidden = false;
      setDataIfChanged(this.coopAlertBar, 'tone', 'danger');
      setTextIfChanged(
        this.coopAlertText,
        topCoop.lastError ?? 'Co-op connection lost.',
      );
      this.topSafeSpotBtn.hidden = true;
      this.topDismissSafeSpotBtn.hidden = true;
      this.topBugBundleBtn.hidden = true;
      this.topRejoinCoopBtn.hidden = topCoop.roomId === null;
      this.topReturnSoloBtn.hidden = false;
    } else if (activeSafeSpot !== null && topCoop !== undefined) {
      this.coopAlertBar.hidden = false;
      setDataIfChanged(this.coopAlertBar, 'tone', 'warn');
      setTextIfChanged(
        this.coopAlertText,
        formatSafeSpotNotice(topCoop, activeSafeSpot),
      );
      this.topSafeSpotBtn.hidden = false;
      setTextIfChanged(
        this.topSafeSpotBtn,
        `Rewind to Safe-Spot (${formatMatchClock(activeSafeSpot.tick)})`,
      );
      this.topDismissSafeSpotBtn.hidden = false;
      this.topBugBundleBtn.hidden = true;
      this.topRejoinCoopBtn.hidden = true;
      this.topReturnSoloBtn.hidden = true;
    } else if (!this.coopAlertBar.hidden) {
      this.coopAlertBar.hidden = true;
      this.topSafeSpotBtn.hidden = true;
      this.topDismissSafeSpotBtn.hidden = true;
      this.topBugBundleBtn.hidden = true;
      this.topRejoinCoopBtn.hidden = true;
      this.topReturnSoloBtn.hidden = true;
    }

    const menuInput = this.buildPlayerMenuInput();
    if (menuInput !== null) {
      this.playerMenu.updateIfOpen(menuInput);
    }

    if (this.devDrawerOpen) {
      this.updateDevDrawer(snapshot);
    }

    this.hotbarCard.refreshCredits(effectiveCredits);

    this.matchOverlay.sync({
      matchStatus: snapshot.matchStatus,
      wave: snapshot.wave,
      waveCount: snapshot.waveCount,
      phaseLabel: phaseDef.label,
      displayTick: clampedTick,
      durationTicks,
      coreHp: snapshot.coreHp,
      coreMaxHp: snapshot.coreMaxHp,
      coreDamageTaken: snapshot.coreDamageTaken,
      totalKilled: snapshot.totalKilled,
      peakIncomePerSec: snapshot.peakIncomePerSec,
      buildingsDestroyed: snapshot.buildingsDestroyed,
      pylonsLost: snapshot.pylonsLost,
      seed: snapshot.seed,
      isRemote,
      lastKnownMinTick: this.lastKnownMinTick,
      coopState: topCoop,
    });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.placementBadgeAnimation !== null) {
      this.placementBadgeAnimation.cancel();
      this.placementBadgeAnimation = null;
    }
    if (this.relayAlertTimerId !== null) {
      window.clearTimeout(this.relayAlertTimerId);
      this.relayAlertTimerId = null;
    }
    this.devReturnFocusEl = null;
    this.stagingCard.dispose();
    this.fieldGuide.dispose();
    this.timeline.dispose();
    this.playerMenu.dispose();
    this.buildDeck.dispose();
    this.hotbarCard.dispose();
    this.matchOverlay.dispose();
    this.layer.remove();
  }

  private buildPlayerMenuInput(): PlayerMenuUpdateInput | null {
    const snap = this.lastSnapshot;
    if (snap === null) return null;
    return {
      seed: snap.seed,
      presetId: snap.presetId,
      mapLayoutId: snap.mapLayoutId,
      shakeEnabled: snap.shakeEnabled,
      devDrawerOpen: this.devDrawerOpen,
      telemetry: snap.telemetry,
      coopState: snap.coopState,
      p2pEnabled: snap.p2pEnabled ?? false,
      peerLinks: snap.peerLinks ?? [],
    };
  }

  private triggerSafeSpotRewind(): void {
    if (this.latestSafeSpotTick >= 0) {
      this.callbacks.onBranchAtTick(this.latestSafeSpotTick, 'safe_spot');
    }
  }

  private triggerImportReplay(): void {
    if (this.callbacks.onImportReplayBytes === undefined) {
      return;
    }
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.swmr,application/octet-stream';
    picker.addEventListener(
      'change',
      () => {
        if (this.disposed) return;
        const file = picker.files?.[0];
        if (file === undefined) return;
        void file
          .arrayBuffer()
          .then((buf) => {
            if (this.disposed) return;
            this.callbacks.onImportReplayBytes?.(new Uint8Array(buf));
            this.playerMenu.hide();
          })
          .catch((err: unknown) => {
            if (this.disposed) return;
            const msg = err instanceof Error ? err.message : String(err);
            this.showError(`Failed to read replay file: ${msg}`);
          });
      },
      { once: true },
    );
    picker.click();
  }

  private updateCoopRosterBar(
    coop: RoomClientState | undefined,
    p2pEnabled: boolean,
    peerLinks: readonly PeerLinkState[],
  ): void {
    if (coop === undefined || coop.phase !== 'connected') {
      if (!this.coopRosterBar.hidden) {
        this.coopRosterBar.hidden = true;
        this.prevRosterKey = '';
      }
      return;
    }

    const transportSummary = summarizePylonNetTransport(
      coop,
      peerLinks,
      p2pEnabled,
    );
    const peerTransportBySlot = new Map<number, string>();
    for (let i = 0; i < peerLinks.length; i++) {
      const link = peerLinks[i];
      if (link !== undefined) {
        peerTransportBySlot.set(link.slot, link.transport);
      }
    }

    const playersKey = coop.players
      .map(
        (p) =>
          `${p.slot}:${p.role}:${p.connected ? 1 : 0}:${peerTransportBySlot.get(p.slot) ?? 'relay'}:${p.displayName}`,
      )
      .join('|');
    const rosterKey = `${coop.roomId ?? ''}|${coop.slot}|${coop.role ?? ''}|${coop.config.playerCount}|${coop.spectatorCount}|${transportSummary.mode}|${transportSummary.label}|${playersKey}`;
    if (this.coopRosterBar.hidden) {
      this.coopRosterBar.hidden = false;
    }
    if (rosterKey === this.prevRosterKey) {
      return;
    }
    this.prevRosterKey = rosterKey;
    this.coopRosterBar.replaceChildren();

    const roomTag = createEl(
      'span',
      'pf-roster-room-tag',
      `${coop.roomId ?? 'Room'} (${coop.connectedPlayerCount}/${coop.config.playerCount})`,
    );
    roomTag.setAttribute('translate', 'no');
    this.coopRosterBar.appendChild(roomTag);

    const transportBadge = createEl(
      'span',
      'pf-roster-transport-badge',
      transportSummary.label,
    );
    transportBadge.dataset['transport'] = transportSummary.mode;
    transportBadge.title = transportSummary.title;
    this.coopRosterBar.appendChild(transportBadge);

    for (let i = 0; i < coop.players.length; i++) {
      const player = coop.players[i];
      if (player === undefined) continue;
      const slotTheme = getPlayerSlotTheme(player.slot);
      const chip = createEl('span', 'pf-roster-player-chip');
      chip.style.setProperty('--slot-color', slotTheme.hex);
      chip.dataset['slot'] = String(player.slot);
      chip.dataset['connected'] = player.connected ? 'true' : 'false';
      chip.dataset['transport'] = peerTransportBySlot.get(player.slot) ?? 'relay';

      const swatch = createEl('span', 'pf-roster-swatch');
      swatch.setAttribute('aria-hidden', 'true');

      const nameEl = createEl('span', 'pf-roster-name', player.displayName);
      nameEl.setAttribute('translate', 'no');

      const badges: string[] = [];
      if (player.role === 'host') badges.push('Host');
      if (coop.slot === player.slot && coop.role !== 'spectator') badges.push('You');
      if (!player.connected) badges.push('Offline');

      chip.append(swatch, nameEl);
      if (badges.length > 0) {
        chip.appendChild(
          createEl('span', 'pf-roster-meta', `· ${badges.join(' · ')}`),
        );
      }
      this.coopRosterBar.appendChild(chip);
    }

    const openSeats = Math.max(0, coop.config.playerCount - coop.players.length);
    if (openSeats > 0) {
      this.coopRosterBar.appendChild(
        createEl('span', 'pf-roster-meta', `+${openSeats} open`),
      );
    }

    const liveWatchers = Math.max(
      coop.spectatorCount,
      coop.role === 'spectator' ? 1 : 0,
    );
    if (liveWatchers > 0) {
      this.coopRosterBar.appendChild(
        createEl(
          'span',
          'pf-roster-meta',
          coop.role === 'spectator' && liveWatchers === 1
            ? 'Spectating'
            : `${liveWatchers} watching`,
        ),
      );
    }
  }

  private updateDevDrawer(snapshot: DevHudSnapshot): void {
    const tel = snapshot.telemetry;
    const tick = tel?.tick ?? 0;
    const branchId = tel?.branchId ?? 0;

    setTextIfChanged(this.fpsVal, formatInt(Math.round(snapshot.fps)));
    setTextIfChanged(
      this.simMsVal,
      tel !== null ? `${tel.simEmaMs.toFixed(1)} ms` : '0.0 ms',
    );
    setTextIfChanged(this.tickVal, formatInt(tick));
    setTextIfChanged(this.branchVal, `#${branchId}`);
    setTextIfChanged(
      this.unitsVal,
      `${formatInt(tel?.activeUnits ?? 0)} / ${formatInt(snapshot.maxUnits)}`,
    );
    setTextIfChanged(
      this.wallsVal,
      `${formatInt(snapshot.wallsBuilt)} (-${formatInt(snapshot.wallsDestroyed)})`,
    );
    setTextIfChanged(
      this.hashVal,
      `0x${(snapshot.rootHash >>> 0).toString(16).padStart(8, '0')}`,
    );

    const isRemote = tel?.clockMode === 'remote';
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

    setDisabledIfChanged(this.stepBtn, isRemote);
  }

  private bindEvents(): void {
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());
    this.legendToggleBtn.addEventListener('click', () => this.toggleLegendDrawer());
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    this.stepBtn.addEventListener('click', () => this.callbacks.onStepOnce());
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

    this.portraitNudgeDismissBtn.addEventListener('click', () => {
      setDataIfChanged(this.portraitNudge, 'dismissed', 'true');
    });

    this.topApproveRewindBtn.addEventListener('click', () => {
      this.callbacks.onApproveCoopRewind?.();
    });
    this.topCancelRewindBtn.addEventListener('click', () => {
      this.callbacks.onCancelOrDeclineCoopRewind?.();
    });
    this.topSafeSpotBtn.addEventListener('click', () => {
      this.triggerSafeSpotRewind();
    });
    this.topDismissSafeSpotBtn.addEventListener('click', () => {
      if (this.latestSafeSpotId > 0) {
        this.callbacks.onDismissSafeSpot?.(this.latestSafeSpotId);
      }
    });
    this.topBugBundleBtn.addEventListener('click', () => {
      this.callbacks.onExportBugBundle?.();
    });

    this.topRejoinCoopBtn.addEventListener('click', () => {
      const roomId =
        this.lastSnapshot?.coopState?.roomId ?? this.playerMenu.getCoopRoomDraft();
      if (roomId.length > 0) {
        this.callbacks.onJoinCoopRoom?.(this.buildCoopJoinIntent(roomId));
      }
    });

    this.topReturnSoloBtn.addEventListener('click', () => {
      this.callbacks.onLeaveCoopRoom?.();
    });
  }
}
