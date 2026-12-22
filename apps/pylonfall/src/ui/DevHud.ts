import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import {
  countMaskBits,
  hasSlotInMask,
} from '@terribleturtles/ironstep/protocol';
import type { RewindProposalReason } from '@terribleturtles/ironstep/protocol';
import type { LockstepLobbyState, RoomClientState } from '../game/net/roomClient.ts';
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
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_WALL,
  SIM_TICK_HZ,
  MAP_LAYOUT_DEFS,
  MAP_LAYOUT_IDS,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
  PLACEABLE_BUILDING_IDS,
  PRESET_DEFS,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  SIM_TUNING,
  STANDARD_CONFIG,
  TILE_DEFS,
  TILE_ORE,
  TILE_ORE_RICH,
  WAVE_PHASE_COUNT,
  WAVE_SPAWN_BURSTS,
  getTurretDef,
  getWavePhaseById,
} from '../game/sim/config.ts';
import type {
  MapLayoutId,
  MatchStatus,
  PlaceableBuildingId,
  PresetId,
} from '../game/sim/config.ts';
import {
  PRESET_DISPLAY_ORDER,
  formatMatchClock,
  formatWaveBurstForecast,
  isWaveBurstTelegraphed,
} from '../game/sim/hudFormat.ts';
import { PLACEABLE_ROLE_META, formatShotsPerSec } from '../game/sim/inspect.ts';
import type { TileInspection } from '../game/sim/inspect.ts';
import {
  createButton,
  createEl,
  createMetric,
  formatBurstGroupsSummary,
  formatInt,
  formatRewindReasonLabel,
  formatSafeSpotNotice,
  formatSpawnFrontDisplayName,
  hidePopoverSafe,
  installToolbarFocusFallback,
  isPopoverCurrentlyOpen,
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
import { PlayerMenuPopover, buildCoopInviteUrl } from './PlayerMenuPopover.ts';
import type { PlayerMenuUpdateInput } from './PlayerMenuPopover.ts';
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

function parseUserSeedInput(raw: string): number | null {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length === 0) return null;
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  const u32 = parsed >>> 0;
  return u32 === 0 ? 1 : u32;
}

function formatBlueprintSpecs(buildingId: PlaceableBuildingId): string {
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

const MIN_COOP_SQUAD_SIZE = 2 as const;
const LOBBY_COPY_FEEDBACK_MS = 2000 as const;
const LOBBY_COUNTDOWN_TICK_MS = 250 as const;

function resolvePresetId(raw: number): PresetId {
  if (raw === PRESET_LARGE) return PRESET_LARGE;
  if (raw === PRESET_STRESS) return PRESET_STRESS;
  return PRESET_STANDARD;
}

function computeLobbyCountdownRemainingMs(lobby: LockstepLobbyState): number {
  if (!lobby.inLobby || lobby.countdownMs <= 0) {
    return 0;
  }
  const elapsed =
    lobby.countdownSyncedAtMs > 0
      ? Math.max(0, Date.now() - lobby.countdownSyncedAtMs)
      : 0;
  return Math.max(0, lobby.countdownMs - elapsed);
}

function formatReadyWaveBriefing(): string {
  const firstBurst = WAVE_SPAWN_BURSTS[0];
  if (firstBurst === undefined) {
    return `Hold the Core for ${formatMatchClock(MATCH_CONFIG.durationTicks)}. Tune map setup, then press Start (Space).`;
  }
  const frontName = formatSpawnFrontDisplayName(firstBurst.front);
  const clock = formatMatchClock(firstBurst.triggerTick);
  const summary = formatBurstGroupsSummary(firstBurst);
  return `Wave 1 strikes the ${frontName} lane in ${clock} (${summary}). Tune map setup, then press Start (Space).`;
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

  private readonly readyCard: HTMLElement;
  private readonly readyTitleEl: HTMLHeadingElement;
  private readonly readyLobbyHeaderActions: HTMLDivElement;
  private readonly readyCopyStatus: HTMLSpanElement;
  private readonly readyCopyInviteBtn: HTMLButtonElement;
  private readonly readyLeaveBtn: HTMLButtonElement;
  private readonly readySeedInput: HTMLInputElement;
  private readonly readyRandomizeBtn: HTMLButtonElement;
  private readonly readyPresetButtons: ReadonlyArray<{
    readonly id: PresetId;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly readyLayoutButtons: ReadonlyArray<{
    readonly id: MapLayoutId;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly readySquadSizeField: HTMLDivElement;
  private readonly readySquadSizeSelect: HTMLSelectElement;
  private readonly readyDescEl: HTMLParagraphElement;
  private readonly readyStartBtn: HTMLButtonElement;
  private readonly readySoloSquadRow: HTMLDivElement;
  private readonly readyInviteBtn: HTMLButtonElement;
  private readonly readyJoinBtn: HTMLButtonElement;
  private readonly readyLobbyRoster: HTMLDivElement;
  private readonly readyLobbyCountdown: HTMLDivElement;
  private readonly readyLobbyActions: HTMLDivElement;
  private readonly readyToggleBtn: HTMLButtonElement;
  private readonly readyLaunchBtn: HTMLButtonElement;
  private readonly readySpectatorNote: HTMLSpanElement;

  private readonly controlsBtn: HTMLButtonElement;
  private readonly controlsPopover: HTMLDivElement;

  private readonly blueprintStrip: HTMLDivElement;
  private readonly blueprintIconSlot: HTMLSpanElement;
  private readonly blueprintNameEl: HTMLSpanElement;
  private readonly blueprintCostEl: HTMLSpanElement;
  private readonly blueprintRoleEl: HTMLSpanElement;
  private readonly blueprintSpecsEl: HTMLSpanElement;
  private readonly blueprintSummaryEl: HTMLSpanElement;
  private readonly blueprintInspectBtn: HTMLButtonElement;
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
  private readonly unaffordableHintEl: HTMLSpanElement;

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
  private readonly buildingButtons: ReadonlyArray<{
    readonly id: PlaceableBuildingId;
    readonly cost: number;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly eraseToolBtn: HTMLButtonElement;
  private readonly centerBtn: HTMLButtonElement;

  private readonly playerMenu: PlayerMenuPopover;
  private readonly timeline: TimelinePanel;
  private readonly fieldGuide: FieldGuideDrawer;
  private readonly hotbarCard: HotbarSpecCard;
  private readonly matchOverlay: MatchOverlayDialog;

  private latestSafeSpotTick = -1;
  private latestSafeSpotId = 0;
  private devDrawerOpen = false;
  private devReturnFocusEl: HTMLElement | null = null;
  private prevReadyPresetId = -1;
  private prevReadyLayoutId = -1;
  private prevReadySeed = -1;
  private lastKnownTick = 0;
  private lastKnownMinTick = 0;
  private lastSnapshot: DevHudSnapshot | null = null;
  private prevWaveProgressTransform = '';
  private prevHotbarTool: CanvasToolMode | null = null;
  private prevHotbarBuildingId: PlaceableBuildingId | null = null;
  private prevHotbarCredits = -1;
  private prevHotbarSpectating = false;
  private prevPauseBtnMode: 'ready' | 'lobby' | 'paused' | 'live' | 'spectator' | null =
    null;
  private prevMuted: boolean | null = null;
  private prevRosterKey = '';
  private prevReadyLobbyRosterKey = '';
  private lobbyCountdownIntervalId: number | null = null;
  private readyCopyStatusTimerId: number | null = null;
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
    this.readyCard = createEl('section', 'pf-panel pf-tactical-rail pf-ready-card');
    this.readyCard.dataset['visible'] = 'false';
    this.readyCard.dataset['mode'] = 'solo';
    this.readyCard.setAttribute('aria-label', 'Sector pre-match setup');

    const readyHeader = createEl('div', 'pf-ready-header');
    this.readyTitleEl = createEl('h2', 'pf-ready-title', 'Sector Ready');

    this.readyLobbyHeaderActions = createEl('div', 'pf-ready-lobby-header-actions');
    this.readyLobbyHeaderActions.hidden = true;
    this.readyCopyStatus = createEl('span', 'pf-copy-status pf-ready-copy-status', 'Copied');
    this.readyCopyStatus.setAttribute('role', 'status');
    this.readyCopyStatus.setAttribute('aria-live', 'polite');
    this.readyCopyStatus.setAttribute('aria-atomic', 'true');
    this.readyCopyStatus.dataset['visible'] = 'false';
    this.readyCopyInviteBtn = createButton(
      'Copy Invite',
      'pf-btn-sm pf-ready-copy-invite-btn',
      'Copy shareable Co-op room invite link',
    );
    this.readyLeaveBtn = createButton(
      'Leave Squad',
      'pf-btn-sm pf-btn-danger pf-ready-leave-btn',
      'Leave this Co-op squad and return to Solo',
    );
    this.readyLobbyHeaderActions.append(
      this.readyCopyStatus,
      this.readyCopyInviteBtn,
      this.readyLeaveBtn,
    );

    const readySeedRow = createEl('div', 'pf-ready-seed-row');
    const readySeedLabel = createEl('label', 'pf-ready-field-label', 'Seed');
    readySeedLabel.htmlFor = 'pf-ready-seed-input';
    this.readySeedInput = createEl('input', 'pf-ready-seed-input');
    this.readySeedInput.id = 'pf-ready-seed-input';
    this.readySeedInput.type = 'text';
    this.readySeedInput.inputMode = 'numeric';
    this.readySeedInput.maxLength = 12;
    this.readySeedInput.autocomplete = 'off';
    this.readySeedInput.spellcheck = false;
    this.readySeedInput.value = '1337';
    this.readySeedInput.setAttribute('translate', 'no');
    this.readyRandomizeBtn = createButton(
      'Randomize',
      'pf-btn-sm',
      'Generate a fresh deterministic map seed',
    );
    readySeedRow.append(readySeedLabel, this.readySeedInput, this.readyRandomizeBtn);
    readyHeader.append(this.readyTitleEl, readySeedRow, this.readyLobbyHeaderActions);

    const readySetupRow = createEl('div', 'pf-ready-setup-row');
    const readySizeField = createEl('div', 'pf-ready-field');
    readySizeField.appendChild(createEl('span', 'pf-ready-field-label', 'Size'));
    const readyPresetGroup = createEl('div', 'pf-ready-seg-group');
    readyPresetGroup.setAttribute('role', 'group');
    readyPresetGroup.setAttribute('aria-label', 'Map size');
    const readyPresetButtons: Array<{
      readonly id: PresetId;
      readonly btn: HTMLButtonElement;
    }> = [];
    for (let i = 0; i < PRESET_DISPLAY_ORDER.length; i++) {
      const presetId = PRESET_DISPLAY_ORDER[i];
      if (presetId === undefined) continue;
      const presetDef = PRESET_DEFS[presetId];
      const shortLabel = `${presetDef.config.width}×${presetDef.config.height}`;
      const btn = createButton(shortLabel, 'pf-btn-sm', presetDef.title);
      btn.dataset['presetId'] = String(presetId);
      btn.setAttribute('aria-pressed', 'false');
      readyPresetGroup.appendChild(btn);
      readyPresetButtons.push({ id: presetId, btn });
    }
    this.readyPresetButtons = readyPresetButtons;
    readySizeField.appendChild(readyPresetGroup);

    const readyLayoutField = createEl('div', 'pf-ready-field');
    readyLayoutField.appendChild(createEl('span', 'pf-ready-field-label', 'Layout'));
    const readyLayoutGroup = createEl('div', 'pf-ready-seg-group');
    readyLayoutGroup.setAttribute('role', 'group');
    readyLayoutGroup.setAttribute('aria-label', 'Map layout');
    const readyLayoutButtons: Array<{
      readonly id: MapLayoutId;
      readonly btn: HTMLButtonElement;
    }> = [];
    for (let i = 0; i < MAP_LAYOUT_IDS.length; i++) {
      const layoutId = MAP_LAYOUT_IDS[i];
      if (layoutId === undefined) continue;
      const def = MAP_LAYOUT_DEFS[layoutId];
      const btn = createButton(def.shortLabel, 'pf-btn-sm', def.title);
      btn.dataset['layoutId'] = String(layoutId);
      btn.setAttribute('aria-pressed', 'false');
      readyLayoutGroup.appendChild(btn);
      readyLayoutButtons.push({ id: layoutId, btn });
    }
    this.readyLayoutButtons = readyLayoutButtons;
    readyLayoutField.appendChild(readyLayoutGroup);

    this.readySquadSizeField = createEl('div', 'pf-ready-field pf-ready-squad-size-field');
    this.readySquadSizeField.hidden = true;
    const squadSizeLabel = createEl('label', 'pf-ready-field-label', 'Squad');
    squadSizeLabel.htmlFor = 'pf-ready-squad-size';
    this.readySquadSizeSelect = createEl('select', 'pf-ready-select');
    this.readySquadSizeSelect.id = 'pf-ready-squad-size';
    this.readySquadSizeSelect.name = 'lobbySquadSize';
    this.readySquadSizeSelect.title = 'Squad player slot capacity (2..8 players)';
    for (let count = MIN_COOP_SQUAD_SIZE; count <= MAX_PLAYER_COUNT; count++) {
      const opt = createEl('option', undefined, `${count} Players`);
      opt.value = String(count);
      if (count === MIN_COOP_SQUAD_SIZE) {
        opt.selected = true;
      }
      this.readySquadSizeSelect.appendChild(opt);
    }
    this.readySquadSizeField.append(squadSizeLabel, this.readySquadSizeSelect);

    readySetupRow.append(readySizeField, readyLayoutField, this.readySquadSizeField);

    this.readyDescEl = createEl('p', 'pf-ready-desc', formatReadyWaveBriefing());
    this.readyStartBtn = createButton(
      'Start Wave Timer (Space)',
      'pf-btn-accent pf-ready-start-btn',
      `Unlock audio and start the ${formatMatchClock(MATCH_CONFIG.durationTicks)} wave clock (Space)`,
    );

    this.readySoloSquadRow = createEl('div', 'pf-ready-solo-squad-row');
    this.readyInviteBtn = createButton(
      'Invite Friends',
      'pf-btn-sm pf-ready-invite-btn',
      'Create a Co-op Waiting Room with current map setup and copy invite link',
    );
    this.readyJoinBtn = createButton(
      'Join Room...',
      'pf-btn-sm pf-ready-join-btn',
      'Open Game Menu to enter an existing Co-op room code',
    );
    this.readySoloSquadRow.append(
      this.readyStartBtn,
      this.readyInviteBtn,
      this.readyJoinBtn,
    );

    this.readyLobbyRoster = createEl('div', 'pf-ready-roster');
    this.readyLobbyRoster.setAttribute('aria-label', 'Co-op lobby squad roster');
    this.readyLobbyRoster.hidden = true;

    this.readyLobbyCountdown = createEl(
      'div',
      'pf-ready-countdown',
      'Click Ready to start countdown',
    );
    this.readyLobbyCountdown.setAttribute('role', 'status');
    this.readyLobbyCountdown.setAttribute('aria-live', 'polite');
    this.readyLobbyCountdown.dataset['state'] = 'idle';
    this.readyLobbyCountdown.hidden = true;

    this.readyLobbyActions = createEl('div', 'pf-ready-lobby-actions');
    this.readyLobbyActions.hidden = true;
    this.readyToggleBtn = createButton(
      'Ready',
      'pf-ready-toggle-btn',
      'Toggle your ready state in the waiting room',
    );
    this.readyToggleBtn.setAttribute('aria-pressed', 'false');
    this.readyLaunchBtn = createButton(
      'Launch Now',
      'pf-btn-accent pf-ready-launch-btn',
      'Start the match immediately (Host)',
    );
    this.readySpectatorNote = createEl(
      'span',
      'pf-ready-spectator-note',
      'Spectating · waiting for squad to launch',
    );
    this.readySpectatorNote.hidden = true;
    this.readyLobbyActions.append(
      this.readyToggleBtn,
      this.readyLaunchBtn,
      this.readySpectatorNote,
    );

    this.readyCard.append(
      readyHeader,
      readySetupRow,
      this.readyDescEl,
      this.readySoloSquadRow,
      this.readyLobbyRoster,
      this.readyLobbyCountdown,
      this.readyLobbyActions,
    );

    // --- Toggleable Non-Colliding 2-Column Field Guide / Map Legend Drawer ---
    this.fieldGuide = new FieldGuideDrawer({
      toggleBtn: this.legendToggleBtn,
      onBeforeOpen: () => {
        setDataIfChanged(this.readyCard, 'visible', 'false');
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

    this.unaffordableHintEl = createEl(
      'span',
      'pf-sr-only',
      'Insufficient credits to place now',
    );
    this.unaffordableHintEl.id = 'pf-unaffordable-hint';

    const hotbarDock = createEl('section', 'pf-panel pf-tactical-rail pf-hotbar-dock');
    hotbarDock.setAttribute('aria-label', 'Build deck');
    this.hotbarDock = hotbarDock;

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
    bottomStack.append(this.placementBadge, hotbarDock);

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
        hidePopoverSafe(this.controlsPopover);
      },
      getRewindContext: () => ({
        isRemote: this.lastSnapshot?.telemetry?.clockMode === 'remote',
        lastKnownTick: this.lastKnownTick,
        lastKnownMinTick: this.lastKnownMinTick,
      }),
    });

    this.layer.append(
      topStack,
      this.readyCard,
      this.fieldGuide.root,
      this.inspectorCard,
      bottomStack,
      this.hotbarCard.root,
      this.tileLiveRegion,
      this.unaffordableHintEl,
      controlsPopover,
      this.matchOverlay.root,
    );
    this.hostElement.appendChild(this.layer);
    this.updateBlueprintStrip('place', BUILDING_WALL, STANDARD_CONFIG.startingCredits);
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
    observer.observe(this.hotbarDock);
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
    return this.playerMenu.isOpen() || isPopoverCurrentlyOpen(this.controlsPopover);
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
    if (!showReadyCard && this.readyCard.contains(document.activeElement)) {
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        active.blur();
      }
    }
    setDataIfChanged(this.readyCard, 'visible', showReadyCard ? 'true' : 'false');
    setDataIfChanged(this.readyCard, 'mode', isCoopLobby ? 'coop-lobby' : 'solo');
    this.syncLobbyCountdownTimer(
      showReadyCard && isCoopLobby && (topCoop?.lobby.countdownMs ?? 0) > 0,
    );
    if (showReadyCard) {
      const isCoopHost = isCoopLobby && topCoop?.role === 'host';
      const disableSetupControls = isCoopLobby && !isCoopHost;

      setTextIfChanged(
        this.readyTitleEl,
        isCoopLobby
          ? `Co-op Lobby · ${topCoop?.roomId ?? ''}`
          : 'Sector Ready',
      );
      this.readyLobbyHeaderActions.hidden = !isCoopLobby;
      this.readySquadSizeField.hidden = !isCoopLobby;
      this.readyDescEl.hidden = isCoopLobby;
      this.readyStartBtn.hidden = isCoopLobby;
      this.readySoloSquadRow.hidden = isCoopLobby;
      this.readyLobbyRoster.hidden = !isCoopLobby;
      this.readyLobbyCountdown.hidden = !isCoopLobby;
      this.readyLobbyActions.hidden = !isCoopLobby;

      setDisabledIfChanged(this.readySeedInput, disableSetupControls);
      setDisabledIfChanged(this.readyRandomizeBtn, disableSetupControls);

      if (snapshot.seed !== this.prevReadySeed) {
        this.prevReadySeed = snapshot.seed;
        if (document.activeElement !== this.readySeedInput) {
          this.readySeedInput.value = String(snapshot.seed);
        }
      }
      if (snapshot.presetId !== this.prevReadyPresetId) {
        this.prevReadyPresetId = snapshot.presetId;
        for (let i = 0; i < this.readyPresetButtons.length; i++) {
          const entry = this.readyPresetButtons[i];
          if (entry === undefined) continue;
          setAttrIfChanged(
            entry.btn,
            'aria-pressed',
            snapshot.presetId === entry.id ? 'true' : 'false',
          );
        }
      }
      for (let i = 0; i < this.readyPresetButtons.length; i++) {
        const entry = this.readyPresetButtons[i];
        if (entry === undefined) continue;
        setDisabledIfChanged(entry.btn, disableSetupControls);
      }

      if (snapshot.mapLayoutId !== this.prevReadyLayoutId) {
        this.prevReadyLayoutId = snapshot.mapLayoutId;
        for (let i = 0; i < this.readyLayoutButtons.length; i++) {
          const entry = this.readyLayoutButtons[i];
          if (entry === undefined) continue;
          setAttrIfChanged(
            entry.btn,
            'aria-pressed',
            snapshot.mapLayoutId === entry.id ? 'true' : 'false',
          );
        }
      }
      for (let i = 0; i < this.readyLayoutButtons.length; i++) {
        const entry = this.readyLayoutButtons[i];
        if (entry === undefined) continue;
        setDisabledIfChanged(entry.btn, disableSetupControls);
      }

      if (isCoopLobby && topCoop !== undefined) {
        setDisabledIfChanged(this.readySquadSizeSelect, !isCoopHost);
        const clampedCount = Math.max(
          MIN_COOP_SQUAD_SIZE,
          Math.min(MAX_PLAYER_COUNT, topCoop.config.playerCount),
        );
        if (
          document.activeElement !== this.readySquadSizeSelect &&
          this.readySquadSizeSelect.value !== String(clampedCount)
        ) {
          this.readySquadSizeSelect.value = String(clampedCount);
        }
        let maxClaimedSlot = 1;
        for (let i = 0; i < topCoop.players.length; i++) {
          const p = topCoop.players[i];
          if (p !== undefined && p.slot > maxClaimedSlot) {
            maxClaimedSlot = p.slot;
          }
        }
        for (let i = 0; i < this.readySquadSizeSelect.options.length; i++) {
          const opt = this.readySquadSizeSelect.options[i];
          if (opt === undefined) continue;
          const optVal = Number.parseInt(opt.value, 10);
          const tooSmall = Number.isFinite(optVal) && optVal < maxClaimedSlot;
          if (opt.disabled !== tooSmall) {
            opt.disabled = tooSmall;
          }
        }

        this.updateReadyLobbyRoster(topCoop);
        this.refreshLobbyCountdownDisplay(topCoop);

        const isLobbySpectator = topCoop.role === 'spectator';
        this.readyToggleBtn.hidden = isLobbySpectator;
        this.readyLaunchBtn.hidden = !isCoopHost;
        this.readySpectatorNote.hidden = !isLobbySpectator;

        if (!isLobbySpectator) {
          const localReady = hasSlotInMask(topCoop.lobby.readyMask, topCoop.slot);
          setTextIfChanged(
            this.readyToggleBtn,
            localReady ? 'Cancel Ready' : 'Ready',
          );
          setAttrIfChanged(
            this.readyToggleBtn,
            'aria-pressed',
            localReady ? 'true' : 'false',
          );
        }
      }
    }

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

    if (
      snapshot.activeTool !== this.prevHotbarTool ||
      snapshot.selectedBuildingId !== this.prevHotbarBuildingId ||
      effectiveCredits !== this.prevHotbarCredits ||
      isSpectating !== this.prevHotbarSpectating
    ) {
      this.prevHotbarTool = snapshot.activeTool;
      this.prevHotbarBuildingId = snapshot.selectedBuildingId;
      this.prevHotbarCredits = effectiveCredits;
      this.prevHotbarSpectating = isSpectating;
      for (let i = 0; i < this.buildingButtons.length; i++) {
        const entry = this.buildingButtons[i];
        if (entry === undefined) continue;
        const pressed =
          !isSpectating &&
          snapshot.activeTool === 'place' &&
          snapshot.selectedBuildingId === entry.id;
        const affordable = effectiveCredits >= entry.cost;
        setDisabledIfChanged(entry.btn, isSpectating);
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
      setDisabledIfChanged(this.eraseToolBtn, isSpectating);
      setAttrIfChanged(
        this.eraseToolBtn,
        'aria-pressed',
        !isSpectating && snapshot.activeTool === 'remove' ? 'true' : 'false',
      );
      setDisabledIfChanged(this.blueprintInspectBtn, isSpectating);
      setAttrIfChanged(
        this.blueprintInspectBtn,
        'aria-pressed',
        isSpectating || snapshot.activeTool === 'inspect' ? 'true' : 'false',
      );
      this.updateBlueprintStrip(
        isSpectating ? 'inspect' : snapshot.activeTool,
        snapshot.selectedBuildingId,
        effectiveCredits,
      );
    }

    // Compact Subrail Co-op Player Roster
    this.updateCoopRosterBar(topCoop);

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
    if (this.lobbyCountdownIntervalId !== null) {
      window.clearInterval(this.lobbyCountdownIntervalId);
      this.lobbyCountdownIntervalId = null;
    }
    if (this.readyCopyStatusTimerId !== null) {
      window.clearTimeout(this.readyCopyStatusTimerId);
      this.readyCopyStatusTimerId = null;
    }
    this.devReturnFocusEl = null;
    this.fieldGuide.dispose();
    this.timeline.dispose();
    this.playerMenu.dispose();
    this.hotbarCard.dispose();
    this.matchOverlay.dispose();
    hidePopoverSafe(this.controlsPopover);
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

  private syncLobbyCountdownTimer(active: boolean): void {
    if (active && this.lobbyCountdownIntervalId === null) {
      this.lobbyCountdownIntervalId = window.setInterval(() => {
        if (this.disposed) return;
        const coop = this.lastSnapshot?.coopState;
        if (coop?.phase === 'connected' && coop.lobby.inLobby) {
          this.refreshLobbyCountdownDisplay(coop);
          const remMs = computeLobbyCountdownRemainingMs(coop.lobby);
          setTextIfChanged(
            this.statePill,
            remMs > 0
              ? `LAUNCH ${Math.max(1, Math.ceil(remMs / 1000))}s`
              : 'LOBBY',
          );
        }
      }, LOBBY_COUNTDOWN_TICK_MS);
    } else if (!active && this.lobbyCountdownIntervalId !== null) {
      window.clearInterval(this.lobbyCountdownIntervalId);
      this.lobbyCountdownIntervalId = null;
    }
  }

  private refreshLobbyCountdownDisplay(coop: RoomClientState): void {
    const remMs = computeLobbyCountdownRemainingMs(coop.lobby);
    if (remMs <= 0) {
      setTextIfChanged(this.readyLobbyCountdown, 'Click Ready to start countdown');
      setDataIfChanged(this.readyLobbyCountdown, 'state', 'idle');
      return;
    }
    const secs = Math.max(1, Math.ceil(remMs / 1000));
    const connectedCount = countMaskBits(coop.connectedMask);
    const allConnectedReady =
      connectedCount > 0 &&
      (coop.lobby.readyMask & coop.connectedMask) === coop.connectedMask &&
      connectedCount >= Math.min(2, coop.config.playerCount);
    if (allConnectedReady) {
      setTextIfChanged(
        this.readyLobbyCountdown,
        `All ready — launching in ${secs}s`,
      );
      setDataIfChanged(this.readyLobbyCountdown, 'state', 'fast');
    } else {
      setTextIfChanged(
        this.readyLobbyCountdown,
        `Launching in ${secs}s — ready up to speed up`,
      );
      setDataIfChanged(this.readyLobbyCountdown, 'state', 'countdown');
    }
  }

  private updateReadyLobbyRoster(coop: RoomClientState): void {
    const playersBySlot = new Map<number, (typeof coop.players)[number]>();
    for (let i = 0; i < coop.players.length; i++) {
      const p = coop.players[i];
      if (p !== undefined) {
        playersBySlot.set(p.slot, p);
      }
    }
    const keyParts: string[] = [
      String(coop.config.playerCount),
      String(coop.slot),
      coop.role ?? '',
      String(coop.lobby.readyMask),
      String(coop.spectatorCount),
    ];
    for (let slot = 1; slot <= coop.config.playerCount; slot++) {
      const p = playersBySlot.get(slot);
      if (p !== undefined) {
        keyParts.push(
          `${slot}:${p.role}:${p.connected ? 1 : 0}:${hasSlotInMask(coop.lobby.readyMask, slot) ? 1 : 0}:${p.displayName}`,
        );
      } else {
        keyParts.push(`${slot}:open`);
      }
    }
    const nextKey = keyParts.join('|');
    if (nextKey === this.prevReadyLobbyRosterKey) {
      return;
    }
    this.prevReadyLobbyRosterKey = nextKey;
    this.readyLobbyRoster.replaceChildren();

    for (let slot = 1; slot <= coop.config.playerCount; slot++) {
      const player = playersBySlot.get(slot);
      const seat = createEl('div', 'pf-ready-seat');
      seat.dataset['slot'] = String(slot);
      if (player !== undefined) {
        const slotTheme = getPlayerSlotTheme(slot);
        seat.style.setProperty('--slot-color', slotTheme.hex);
        const ready =
          player.connected && hasSlotInMask(coop.lobby.readyMask, slot);
        const statusKey = !player.connected
          ? 'offline'
          : ready
            ? 'ready'
            : 'waiting';
        seat.dataset['status'] = statusKey;

        const swatch = createEl('span', 'pf-roster-swatch');
        swatch.setAttribute('aria-hidden', 'true');
        const nameEl = createEl('span', 'pf-ready-seat-name', player.displayName);
        nameEl.setAttribute('translate', 'no');

        const tags: string[] = [];
        if (player.role === 'host') tags.push('Host');
        if (coop.slot === slot && coop.role !== 'spectator') tags.push('You');

        const badgeLabel =
          statusKey === 'offline'
            ? 'Offline'
            : statusKey === 'ready'
              ? 'Ready'
              : 'Waiting';
        const badge = createEl('span', 'pf-ready-seat-badge', badgeLabel);
        badge.dataset['status'] = statusKey;

        seat.append(swatch, nameEl);
        if (tags.length > 0) {
          seat.appendChild(createEl('span', 'pf-ready-seat-tag', tags.join(' · ')));
        }
        seat.appendChild(badge);
      } else {
        seat.dataset['status'] = 'open';
        const openLabel = createEl('span', 'pf-ready-seat-open', `Seat ${slot} · Open Seat`);
        seat.appendChild(openLabel);
      }
      this.readyLobbyRoster.appendChild(seat);
    }

    const liveWatchers = Math.max(
      coop.spectatorCount,
      coop.role === 'spectator' ? 1 : 0,
    );
    if (liveWatchers > 0) {
      this.readyLobbyRoster.appendChild(
        createEl(
          'span',
          'pf-ready-seat-watchers',
          liveWatchers === 1 ? '1 spectator' : `${liveWatchers} spectators`,
        ),
      );
    }
  }

  private showReadyCopyFeedback(label: string): void {
    setTextIfChanged(this.readyCopyStatus, label);
    setDataIfChanged(this.readyCopyStatus, 'visible', 'true');
    if (this.readyCopyStatusTimerId !== null) {
      window.clearTimeout(this.readyCopyStatusTimerId);
    }
    this.readyCopyStatusTimerId = window.setTimeout(() => {
      this.readyCopyStatusTimerId = null;
      if (!this.disposed) {
        setDataIfChanged(this.readyCopyStatus, 'visible', 'false');
      }
    }, LOBBY_COPY_FEEDBACK_MS);
  }

  private copyLobbyInviteUrl(roomId: string, recordOnButton: HTMLButtonElement): void {
    const cleanRoom = roomId.trim();
    if (cleanRoom.length === 0) return;
    const inviteUrl = buildCoopInviteUrl(cleanRoom, false);
    recordOnButton.dataset['lastCopiedUrl'] = inviteUrl;
    this.readyCopyInviteBtn.dataset['lastCopiedUrl'] = inviteUrl;

    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard !== undefined &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      void navigator.clipboard
        .writeText(inviteUrl)
        .then(() => {
          this.showReadyCopyFeedback('Invite link copied');
        })
        .catch(() => {
          this.showReadyCopyFeedback(`Share ?room=${cleanRoom}`);
        });
    } else {
      this.showReadyCopyFeedback(`Share ?room=${cleanRoom}`);
    }
  }

  private emitHostLobbyConfigChange(overrides: {
    readonly presetId?: PresetId;
    readonly mapLayoutId?: MapLayoutId;
    readonly playerCount?: number;
    readonly seed?: number;
  }): boolean {
    const snap = this.lastSnapshot;
    const coop = snap?.coopState;
    if (
      snap === null ||
      coop === undefined ||
      coop.phase !== 'connected' ||
      !coop.lobby.inLobby
    ) {
      return false;
    }
    if (coop.role !== 'host') {
      return true;
    }
    const presetId = overrides.presetId ?? resolvePresetId(snap.presetId);
    const mapLayoutId = overrides.mapLayoutId ?? snap.mapLayoutId;
    const playerCount = overrides.playerCount ?? coop.config.playerCount;
    const seed = overrides.seed ?? snap.seed;
    this.callbacks.onLobbyConfigChange?.({
      presetId,
      mapLayoutId,
      playerCount,
      seed,
    });
    return true;
  }

  private updateCoopRosterBar(coop: RoomClientState | undefined): void {
    if (coop === undefined || coop.phase !== 'connected') {
      if (!this.coopRosterBar.hidden) {
        this.coopRosterBar.hidden = true;
        this.prevRosterKey = '';
      }
      return;
    }

    const playersKey = coop.players
      .map((p) => `${p.slot}:${p.role}:${p.connected ? 1 : 0}:${p.displayName}`)
      .join('|');
    const rosterKey = `${coop.roomId ?? ''}|${coop.slot}|${coop.role ?? ''}|${coop.config.playerCount}|${coop.spectatorCount}|${playersKey}`;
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

    for (let i = 0; i < coop.players.length; i++) {
      const player = coop.players[i];
      if (player === undefined) continue;
      const slotTheme = getPlayerSlotTheme(player.slot);
      const chip = createEl('span', 'pf-roster-player-chip');
      chip.style.setProperty('--slot-color', slotTheme.hex);
      chip.dataset['slot'] = String(player.slot);
      chip.dataset['connected'] = player.connected ? 'true' : 'false';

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
    this.readyStartBtn.addEventListener('click', () => this.callbacks.onStartMatch());
    this.readyInviteBtn.addEventListener('click', () => {
      const roomId = this.playerMenu.ensureCoopRoomDraft();
      const intent = this.playerMenu.buildCoopJoinIntent(roomId, false);
      this.copyLobbyInviteUrl(roomId, this.readyInviteBtn);
      if (this.callbacks.onInviteFriends !== undefined) {
        this.callbacks.onInviteFriends(intent);
      } else {
        this.callbacks.onJoinCoopRoom?.(intent);
      }
    });
    this.readyJoinBtn.addEventListener('click', () => {
      this.playerMenu.openForRoomJoin();
    });
    this.readyCopyInviteBtn.addEventListener('click', () => {
      const activeRoom =
        this.lastSnapshot?.coopState?.roomId ?? this.playerMenu.getCoopRoomDraft();
      this.copyLobbyInviteUrl(activeRoom, this.readyCopyInviteBtn);
    });
    this.readyLeaveBtn.addEventListener('click', () => {
      this.playerMenu.rollCoopRoomDraft();
      this.callbacks.onLeaveCoopRoom?.();
    });
    this.readyToggleBtn.addEventListener('click', () => {
      const coop = this.lastSnapshot?.coopState;
      if (
        coop === undefined ||
        coop.phase !== 'connected' ||
        !coop.lobby.inLobby ||
        coop.role === 'spectator'
      ) {
        return;
      }
      const currentlyReady = hasSlotInMask(coop.lobby.readyMask, coop.slot);
      this.callbacks.onLobbyReadyToggle?.(!currentlyReady);
    });
    this.readyLaunchBtn.addEventListener('click', () => {
      this.callbacks.onLobbyStart?.();
    });
    this.readySquadSizeSelect.addEventListener('change', () => {
      const parsed = Number.parseInt(this.readySquadSizeSelect.value, 10);
      if (
        !Number.isInteger(parsed) ||
        parsed < MIN_COOP_SQUAD_SIZE ||
        parsed > MAX_PLAYER_COUNT
      ) {
        return;
      }
      this.emitHostLobbyConfigChange({ playerCount: parsed });
    });

    this.readyRandomizeBtn.addEventListener('click', () => {
      this.callbacks.onResetMap();
    });
    const commitReadySeed = (): void => {
      const parsed = parseUserSeedInput(this.readySeedInput.value);
      if (parsed === null) {
        if (this.lastSnapshot !== null) {
          this.readySeedInput.value = String(this.lastSnapshot.seed);
        }
        return;
      }
      this.readySeedInput.value = String(parsed);
      if (this.lastSnapshot === null || parsed !== this.lastSnapshot.seed) {
        if (!this.emitHostLobbyConfigChange({ seed: parsed })) {
          this.callbacks.onSetSeed?.(parsed);
        }
      }
    };
    this.readySeedInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitReadySeed();
      }
    });
    this.readySeedInput.addEventListener('blur', () => {
      commitReadySeed();
    });
    for (let i = 0; i < this.readyPresetButtons.length; i++) {
      const entry = this.readyPresetButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        if (!this.emitHostLobbyConfigChange({ presetId: entry.id })) {
          this.callbacks.onSelectPreset(entry.id);
        }
      });
    }
    for (let i = 0; i < this.readyLayoutButtons.length; i++) {
      const entry = this.readyLayoutButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        if (!this.emitHostLobbyConfigChange({ mapLayoutId: entry.id })) {
          this.callbacks.onSelectMapLayout?.(entry.id);
        }
      });
    }

    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());
    this.legendToggleBtn.addEventListener('click', () => this.toggleLegendDrawer());
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    this.controlsPopover.addEventListener('toggle', (event) => {
      const open =
        'newState' in event && typeof event.newState === 'string'
          ? event.newState === 'open'
          : isPopoverCurrentlyOpen(this.controlsPopover);
      setAttrIfChanged(this.controlsBtn, 'aria-expanded', open ? 'true' : 'false');
      if (open) {
        this.hotbarCard.hide();
      }
    });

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

    const onHotbarTouchCue = (isTouch: boolean): void => {
      setDataIfChanged(this.blueprintStrip, 'touchCue', isTouch ? 'true' : 'false');
    };
    this.blueprintInspectBtn.addEventListener('pointerdown', (event) => {
      onHotbarTouchCue(event.pointerType === 'touch');
    });
    this.blueprintInspectBtn.addEventListener('click', () => {
      if (this.lastSnapshot?.activeTool === 'inspect') {
        this.callbacks.onSelectTool('place');
      } else {
        this.callbacks.onSelectTool('inspect');
      }
    });

    for (let i = 0; i < this.buildingButtons.length; i++) {
      const entry = this.buildingButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => this.callbacks.onSelectBuilding(entry.id));
      this.hotbarCard.bindTrigger(
        entry.btn,
        { kind: 'building', buildingId: entry.id },
        onHotbarTouchCue,
      );
    }
    this.eraseToolBtn.addEventListener('click', () => this.callbacks.onSelectTool('remove'));
    this.hotbarCard.bindTrigger(
      this.eraseToolBtn,
      { kind: 'tool', tool: 'erase' },
      onHotbarTouchCue,
    );
    this.centerBtn.addEventListener('click', () => this.callbacks.onCenterCamera());
    this.hotbarCard.bindTrigger(
      this.centerBtn,
      { kind: 'tool', tool: 'center' },
      onHotbarTouchCue,
    );
    this.hotbarCard.bindTrigger(
      this.controlsBtn,
      { kind: 'tool', tool: 'controls' },
      onHotbarTouchCue,
    );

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
