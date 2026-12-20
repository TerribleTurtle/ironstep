import type { WorkerTelemetry } from '../engine/runtime/workerRuntime.ts';
import { SIM_TICK_HZ } from '../engine/sim/types.ts';
import {
  MAX_DISPLAY_NAME_LEN,
  formatDefaultPlayerName,
  sanitizeDisplayName,
} from '../game/net/protocol.ts';
import type { RewindProposalReason } from '../game/net/protocol.ts';
import type { RoomClientState } from '../game/net/roomClient.ts';
import type { HudSafeInsets } from '../game/render/camera.ts';
import type {
  CanvasToolMode,
  PlacementFeedbackState,
  TileInspectSource,
} from '../game/render/pixiRenderer.ts';
import { JUICE_THEME, getPlayerSlotTheme } from '../game/render/theme.ts';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_WALL,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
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
import type {
  MapLayoutId,
  MatchStatus,
  PlaceableBuildingId,
  PresetId,
} from '../game/sim/config.ts';
import { PLACEABLE_ROLE_META, formatShotsPerSec } from '../game/sim/inspect.ts';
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
  imminentUrgencyTicks: 10 * SIM_TICK_HZ,
  progressScalePct: 100,
  coreCriticalPct: 35,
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
  readonly nextWaveTick: number;
  readonly nextBurstTick: number;
  readonly nextBurstIndex: number;
  readonly muted: boolean;
  readonly shakeEnabled: boolean;
  readonly soloReadyPending: boolean;
  readonly pausedByLegend: boolean;
  readonly rootHash: number;
  readonly telemetry: WorkerTelemetry | null;
  readonly coopState?: RoomClientState;
}

const INT_FORMATTER = new Intl.NumberFormat();

function formatInt(value: number): string {
  return INT_FORMATTER.format(Math.trunc(value));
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

function createMetric(
  label: string,
  extraClass?: string,
): { root: HTMLSpanElement; value: HTMLSpanElement } {
  const root = createEl(
    'span',
    extraClass !== undefined ? `pf-metric ${extraClass}` : 'pf-metric',
  );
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

type HotbarHoverTarget =
  | { readonly kind: 'building'; readonly buildingId: PlaceableBuildingId }
  | { readonly kind: 'tool'; readonly tool: 'erase' | 'center' | 'controls' };

const MAX_LOCAL_BOOKMARKS = 8 as const;
const HOTBAR_CARD_SHOW_DELAY_MS = 120 as const;
const HOTBAR_CARD_HIDE_DELAY_MS = 130 as const;
const COPY_FEEDBACK_RESET_MS = 2000 as const;
const DISPLAY_NAME_STORAGE_KEY = 'pylonfall.player.displayName' as const;
const MIN_COOP_TEAM_SIZE = 2 as const;

function readPersistedDisplayName(): string {
  try {
    const raw = window.localStorage.getItem(DISPLAY_NAME_STORAGE_KEY);
    if (raw === null) return '';
    return sanitizeDisplayName(raw) ?? '';
  } catch {
    return '';
  }
}

function writePersistedDisplayName(raw: string): void {
  try {
    const clean = sanitizeDisplayName(raw);
    if (clean === null) {
      window.localStorage.removeItem(DISPLAY_NAME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, clean);
    }
  } catch {
    // Ignore restricted storage cleanly
  }
}

function countBits32(mask: number): number {
  let m = mask >>> 0;
  let c = 0;
  while (m !== 0) {
    c += m & 1;
    m >>>= 1;
  }
  return c;
}

function resolveHudPlayerName(
  coop: RoomClientState | undefined,
  slot: number,
): string {
  if (coop !== undefined) {
    for (let i = 0; i < coop.players.length; i++) {
      const p = coop.players[i];
      if (p !== undefined && p.slot === slot) {
        return p.displayName;
      }
    }
  }
  return formatDefaultPlayerName(slot);
}

function formatRewindReasonLabel(
  reason: RewindProposalReason | undefined,
): string {
  if (reason === 'safe_spot') return 'Safe-Spot checkpoint';
  if (reason === 'desync') return 'desync recovery';
  return 'timeline branch';
}

function formatSafeSpotNotice(
  coop: RoomClientState,
  spot: { readonly tick: number; readonly reason: string },
): string {
  const match = /^disconnect:slot-(\d+)$/.exec(spot.reason);
  if (match !== null) {
    const slotNum = Number.parseInt(match[1] ?? '0', 10);
    if (slotNum >= 1) {
      const peerName = resolveHudPlayerName(coop, slotNum);
      return `${peerName} disconnected at ${formatMatchClock(spot.tick)} — team Safe-Spot saved.`;
    }
  }
  return `Team Safe-Spot saved at ${formatMatchClock(spot.tick)}.`;
}

const MAP_LAYOUT_OPTIONS: ReadonlyArray<{
  readonly id: MapLayoutId;
  readonly label: string;
  readonly title: string;
}> = [
  {
    id: MAP_LAYOUT_CANYON,
    label: 'Canyon',
    title: 'Sculpted 4-lane canyon with choke points and outer Rich Ore pockets',
  },
  {
    id: MAP_LAYOUT_OPEN,
    label: 'Open',
    title: 'Open frontier arena with wide perimeter approaches',
  },
];

function parseUserSeedInput(raw: string): number | null {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length === 0) return null;
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  const u32 = parsed >>> 0;
  return u32 === 0 ? 1 : u32;
}

function restoreFocusSafe(
  target: HTMLElement | null,
  container: HTMLElement,
): void {
  if (
    target !== null &&
    target !== document.body &&
    target !== document.documentElement &&
    target.isConnected &&
    !target.hasAttribute('disabled')
  ) {
    target.focus({ preventScroll: true });
    return;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && container.contains(active)) {
    active.blur();
  }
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

function isPopoverCurrentlyOpen(el: HTMLElement): boolean {
  try {
    return el.matches(':popover-open');
  } catch {
    return el.classList.contains(':popover-open');
  }
}

function hidePopoverSafe(el: HTMLElement): void {
  if (!isPopoverCurrentlyOpen(el)) return;
  if (typeof el.hidePopover === 'function') {
    try {
      el.hidePopover();
    } catch {
      // Ignore if already closed in top layer
    }
  }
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
  private readonly shakeBtn: HTMLButtonElement;
  private readonly legendToggleBtn: HTMLButtonElement;
  private readonly menuToggleBtn: HTMLButtonElement;
  private readonly menuPopover: HTMLDivElement;
  private readonly menuSeedVal: HTMLSpanElement;
  private readonly menuLayoutButtons: ReadonlyArray<{
    readonly id: MapLayoutId;
    readonly btn: HTMLButtonElement;
    readonly defaultTitle: string;
  }>;
  private readonly menuRetrySeedBtn: HTMLButtonElement;
  private readonly devToggleBtn: HTMLButtonElement;
  private readonly devDrawer: HTMLElement;
  private readonly coopRosterBar: HTMLElement;
  private readonly timelinePillBtn: HTMLButtonElement;
  private readonly timelinePanel: HTMLElement;
  private readonly timelineCloseBtn: HTMLButtonElement;
  private readonly timelinePinsRow: HTMLDivElement;
  private readonly timelineBookmarkBtn: HTMLButtonElement;
  private readonly timelineExportBtn: HTMLButtonElement;
  private readonly timelineImportBtn: HTMLButtonElement;
  private readonly timelineReplayHint: HTMLSpanElement;
  private readonly menuReplayHint: HTMLSpanElement;
  private readonly readyCard: HTMLElement;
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
  private readonly readyStartBtn: HTMLButtonElement;
  private readonly legendDrawer: HTMLElement;
  private readonly legendPausePill: HTMLSpanElement;
  private readonly legendCloseBtn: HTMLButtonElement;
  private readonly controlsBtn: HTMLButtonElement;
  private readonly controlsPopover: HTMLDivElement;

  private readonly hotbarCard: HTMLDivElement;
  private readonly hotbarCardCat: HTMLSpanElement;
  private readonly hotbarCardKey: HTMLElement;
  private readonly hotbarCardIcon: HTMLSpanElement;
  private readonly hotbarCardTitle: HTMLHeadingElement;
  private readonly hotbarCardCost: HTMLSpanElement;
  private readonly hotbarCardStats: HTMLDListElement;
  private readonly hotbarCardDesc: HTMLParagraphElement;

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
  private readonly presetButtons: ReadonlyArray<{
    readonly id: PresetId;
    readonly btn: HTMLButtonElement;
    readonly defaultTitle: string;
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
  private readonly coopNameInput: HTMLInputElement;
  private readonly coopSizeSelect: HTMLSelectElement;
  private readonly coopSpectatorCheck: HTMLInputElement;
  private readonly coopCopyInviteBtn: HTMLButtonElement;
  private readonly coopCopyStatus: HTMLSpanElement;
  private readonly coopConnectBtn: HTMLButtonElement;
  private readonly coopStatusReadout: HTMLSpanElement;
  private readonly coopApproveRewindBtn: HTMLButtonElement;
  private readonly coopCancelRewindBtn: HTMLButtonElement;
  private readonly coopSafeSpotBtn: HTMLButtonElement;
  private readonly coopBugBundleBtn: HTMLButtonElement;
  private latestSafeSpotTick = -1;
  private latestSafeSpotId = 0;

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
  private readonly continueDialogBtn: HTMLButtonElement;

  private isScrubbing = false;
  private pendingRemoteScrubTick: number | null = null;
  private devDrawerOpen = false;
  private devReturnFocusEl: HTMLElement | null = null;
  private timelineOpen = false;
  private timelineReturnFocusEl: HTMLElement | null = null;
  private localBookmarks: number[] = [];
  private lastPinsKey = '';
  private legendDrawerOpen = false;
  private legendReturnFocusEl: HTMLElement | null = null;
  private menuPopoverOpen = false;
  private hotbarCardVisible = false;
  private hotbarCardTarget: HotbarHoverTarget | null = null;
  private hotbarCardSpecKey = '';
  private hotbarCardShowTimer: number | null = null;
  private hotbarCardHideTimer: number | null = null;
  private prevReadyPresetId = -1;
  private prevReadyLayoutId = -1;
  private prevReadySeed = -1;
  private prevSeedSynced = -1;
  private lastKnownTick = 0;
  private lastKnownMinTick = 0;
  private lastKnownMaxTick = 0;
  private dismissedOutcome: MatchStatus = MATCH_STATUS_ACTIVE;
  private lastSnapshot: DevHudSnapshot | null = null;
  private prevWaveProgressTransform = '';
  private prevSliderMin = '';
  private prevSliderMax = '';
  private prevSliderVal = '';
  private prevHotbarTool: CanvasToolMode | null = null;
  private prevHotbarBuildingId: PlaceableBuildingId | null = null;
  private prevHotbarCredits = -1;
  private prevHotbarSpectating = false;
  private prevPauseBtnMode: 'ready' | 'paused' | 'live' | 'spectator' | null = null;
  private prevMuted: boolean | null = null;
  private prevShakeEnabled: boolean | null = null;
  private prevRosterKey = '';
  private copyStatusTimerId: number | null = null;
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
    this.waveBadge = createEl('span', 'pf-wave-badge', `WAVE 1/${WAVE_PHASE_COUNT} · CALM`);
    this.waveBadge.dataset['phase'] = 'calm';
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
    this.pauseBtn = createButton('Pause', 'pf-btn-accent pf-pause-btn', 'Pause / Resume (Space)');
    this.legendToggleBtn = createButton(
      'Legend',
      'pf-legend-toggle',
      'Toggle field guide for ore nodes, terrain, enemies & power states (L)',
    );
    this.legendToggleBtn.prepend(createToolIconSvg('legend', 15));
    this.legendToggleBtn.setAttribute('aria-expanded', 'false');
    this.legendToggleBtn.setAttribute('aria-controls', 'pf-legend-drawer');

    this.muteBtn = createButton('Mute', 'pf-btn-mute', 'Toggle procedural audio mute (M)');
    this.muteBtn.setAttribute('aria-pressed', 'false');

    this.menuToggleBtn = createButton(
      'Menu',
      'pf-menu-toggle',
      'Open game menu: Co-op, arena presets, seed restart, replays, shake & developer tools',
    );
    this.menuToggleBtn.id = 'pf-menu-trigger';
    this.menuToggleBtn.setAttribute('popovertarget', 'pf-player-menu');
    this.menuToggleBtn.setAttribute('aria-expanded', 'false');
    this.menuToggleBtn.setAttribute('aria-controls', 'pf-player-menu');

    // --- Live Player Menu Popover (placed immediately after trigger; decoupled from Dev Drawer) ---
    this.menuPopover = createEl('div', 'pf-panel pf-menu-popover');
    this.menuPopover.id = 'pf-player-menu';
    this.menuPopover.setAttribute('popover', 'auto');
    this.menuPopover.setAttribute('aria-labelledby', 'pf-menu-title');

    const menuHeader = createEl('div', 'pf-menu-header');
    const menuTitleGroup = createEl('div', 'pf-menu-title-group');
    const menuTitle = createEl('h2', 'pf-menu-title', 'Game Menu');
    menuTitle.id = 'pf-menu-title';
    this.menuSeedVal = createEl('span', 'pf-menu-seed', 'Seed —');
    this.menuSeedVal.setAttribute('translate', 'no');
    menuTitleGroup.append(menuTitle, this.menuSeedVal);
    const menuCloseBtn = createButton('Close', 'pf-btn-sm', 'Close game menu (Esc)');
    menuCloseBtn.setAttribute('popovertarget', 'pf-player-menu');
    menuCloseBtn.setAttribute('popovertargetaction', 'hide');
    menuHeader.append(menuTitleGroup, menuCloseBtn);

    // Menu Section 1: Match & Arena Presets
    const menuMatchSec = createEl('div', 'pf-menu-section');
    menuMatchSec.appendChild(createEl('h3', 'pf-menu-section-title', 'Match & Arena'));
    const presetGroup = createEl('div', 'pf-menu-presets');
    presetGroup.setAttribute('role', 'group');
    presetGroup.setAttribute('aria-label', 'Arena size presets');
    const presetButtons: Array<{
      readonly id: PresetId;
      readonly btn: HTMLButtonElement;
      readonly defaultTitle: string;
    }> = [];
    for (let i = 0; i < PRESET_DISPLAY_ORDER.length; i++) {
      const presetId = PRESET_DISPLAY_ORDER[i];
      if (presetId === undefined) continue;
      const presetDef = PRESET_DEFS[presetId];
      const btn = createButton(presetDef.label, undefined, presetDef.title);
      btn.setAttribute('aria-pressed', 'false');
      presetGroup.appendChild(btn);
      presetButtons.push({ id: presetId, btn, defaultTitle: presetDef.title });
    }
    this.presetButtons = presetButtons;

    const menuLayoutGroup = createEl('div', 'pf-menu-btn-grid');
    menuLayoutGroup.setAttribute('role', 'group');
    menuLayoutGroup.setAttribute('aria-label', 'Arena layout');
    const menuLayoutButtons: Array<{
      readonly id: MapLayoutId;
      readonly btn: HTMLButtonElement;
      readonly defaultTitle: string;
    }> = [];
    for (let i = 0; i < MAP_LAYOUT_OPTIONS.length; i++) {
      const opt = MAP_LAYOUT_OPTIONS[i];
      if (opt === undefined) continue;
      const btn = createButton(opt.label, undefined, opt.title);
      btn.setAttribute('aria-pressed', 'false');
      menuLayoutGroup.appendChild(btn);
      menuLayoutButtons.push({ id: opt.id, btn, defaultTitle: opt.title });
    }
    this.menuLayoutButtons = menuLayoutButtons;

    const matchActionsRow = createEl('div', 'pf-menu-btn-grid');
    this.menuRetrySeedBtn = createButton(
      'Retry Seed',
      'pf-btn-accent',
      'Restart the current canyon seed from 0:00',
    );
    this.resetBtn = createButton(
      'New Seed',
      undefined,
      'Generate a fresh deterministic canyon seed',
    );
    matchActionsRow.append(this.menuRetrySeedBtn, this.resetBtn);
    menuMatchSec.append(presetGroup, menuLayoutGroup, matchActionsRow);

    // Menu Section 2: Co-op Room
    const menuCoopSec = createEl('div', 'pf-menu-section');
    menuCoopSec.appendChild(createEl('h3', 'pf-menu-section-title', 'Co-op Room'));

    const coopProfileGrid = createEl('div', 'pf-coop-grid-row');
    const nameField = createEl('div', 'pf-coop-field');
    const coopNameLabel = createEl('label', 'pf-coop-label', 'Callsign');
    coopNameLabel.htmlFor = 'pf-coop-name-input';
    this.coopNameInput = createEl('input', 'pf-coop-input');
    this.coopNameInput.id = 'pf-coop-name-input';
    this.coopNameInput.name = 'coopDisplayName';
    this.coopNameInput.type = 'text';
    this.coopNameInput.maxLength = MAX_DISPLAY_NAME_LEN;
    this.coopNameInput.placeholder = 'Player 1..8';
    this.coopNameInput.autocomplete = 'off';
    this.coopNameInput.spellcheck = false;
    this.coopNameInput.value = readPersistedDisplayName();
    nameField.append(coopNameLabel, this.coopNameInput);

    const sizeField = createEl('div', 'pf-coop-field');
    const coopSizeLabel = createEl('label', 'pf-coop-label', 'Team Size');
    coopSizeLabel.htmlFor = 'pf-coop-size-select';
    this.coopSizeSelect = createEl('select', 'pf-coop-select');
    this.coopSizeSelect.id = 'pf-coop-size-select';
    this.coopSizeSelect.name = 'coopPlayerCount';
    this.coopSizeSelect.title = 'Team slot capacity when creating a new Co-op room (2..8 players)';
    for (let count = MIN_COOP_TEAM_SIZE; count <= MAX_PLAYER_COUNT; count++) {
      const opt = createEl('option', undefined, `${count} Players`);
      opt.value = String(count);
      if (count === MIN_COOP_TEAM_SIZE) {
        opt.selected = true;
      }
      this.coopSizeSelect.appendChild(opt);
    }
    sizeField.append(coopSizeLabel, this.coopSizeSelect);
    coopProfileGrid.append(nameField, sizeField);

    const coopLabel = createEl('label', 'pf-coop-label', 'Room ID');
    coopLabel.htmlFor = 'pf-coop-room-input';
    const coopFormRow = createEl('div', 'pf-coop-form-row');
    this.coopRoomInput = createEl('input', 'pf-coop-input');
    this.coopRoomInput.id = 'pf-coop-room-input';
    this.coopRoomInput.name = 'coopRoom';
    this.coopRoomInput.type = 'text';
    this.coopRoomInput.value = 'canyon-1';
    this.coopRoomInput.maxLength = 32;
    this.coopRoomInput.autocomplete = 'off';
    this.coopRoomInput.spellcheck = false;
    this.coopRoomInput.setAttribute('translate', 'no');

    this.coopConnectBtn = createButton(
      'Join Co-op',
      'pf-btn-accent',
      'Connect or disconnect from a Cloudflare Durable Object Co-op Relay Room',
    );
    coopFormRow.append(this.coopRoomInput, this.coopConnectBtn);

    const coopOptionsRow = createEl('div', 'pf-coop-options-row');
    const spectatorLabel = createEl('label', 'pf-coop-check-label');
    this.coopSpectatorCheck = createEl('input', 'pf-coop-checkbox');
    this.coopSpectatorCheck.id = 'pf-coop-spectator-check';
    this.coopSpectatorCheck.type = 'checkbox';
    spectatorLabel.append(
      this.coopSpectatorCheck,
      createEl('span', undefined, 'Join as Spectator'),
    );

    const inviteWrap = createEl('div', 'pf-coop-invite-wrap');
    this.coopCopyStatus = createEl('span', 'pf-copy-status', 'Copied');
    this.coopCopyStatus.setAttribute('role', 'status');
    this.coopCopyStatus.setAttribute('aria-live', 'polite');
    this.coopCopyStatus.setAttribute('aria-atomic', 'true');
    this.coopCopyStatus.dataset['visible'] = 'false';
    this.coopCopyInviteBtn = createButton(
      'Copy Invite Link',
      'pf-btn-sm',
      'Copy shareable room invite link to clipboard',
    );
    this.coopCopyInviteBtn.id = 'pf-coop-copy-invite-btn';
    inviteWrap.append(this.coopCopyStatus, this.coopCopyInviteBtn);
    coopOptionsRow.append(spectatorLabel, inviteWrap);

    this.coopStatusReadout = createEl('span', 'pf-coop-status', 'Offline · Solo 20Hz Clock');

    const coopActionsRow = createEl('div', 'pf-btn-group');
    this.coopApproveRewindBtn = createButton(
      'Approve Rewind',
      'pf-btn-warn',
      'Vote to approve peer rewind proposal',
    );
    this.coopApproveRewindBtn.hidden = true;

    this.coopCancelRewindBtn = createButton(
      'Decline',
      'pf-btn-sm',
      'Cancel or decline active rewind proposal',
    );
    this.coopCancelRewindBtn.hidden = true;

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

    coopActionsRow.append(
      this.coopApproveRewindBtn,
      this.coopCancelRewindBtn,
      this.coopSafeSpotBtn,
      this.coopBugBundleBtn,
    );
    menuCoopSec.append(
      coopProfileGrid,
      coopLabel,
      coopFormRow,
      coopOptionsRow,
      this.coopStatusReadout,
      coopActionsRow,
    );

    // Menu Section 3: Replays
    const menuReplaySec = createEl('div', 'pf-menu-section');
    menuReplaySec.appendChild(createEl('h3', 'pf-menu-section-title', 'Replays (.swmr)'));
    const replayActionsRow = createEl('div', 'pf-menu-btn-grid');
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
    replayActionsRow.append(this.exportReplayBtn, this.importReplayBtn);
    this.menuReplayHint = createEl('span', 'pf-replay-hint', '');
    this.menuReplayHint.hidden = true;
    menuReplaySec.append(replayActionsRow, this.menuReplayHint);

    // Menu Section 4: Display & Developer Tools
    const menuToolsSec = createEl('div', 'pf-menu-section');
    menuToolsSec.appendChild(createEl('h3', 'pf-menu-section-title', 'Display & Tools'));
    const toolsRow = createEl('div', 'pf-menu-btn-grid');
    this.shakeBtn = createButton(
      'Shake',
      'pf-btn-shake',
      'Toggle combat camera shake (auto-disabled under reduced motion)',
    );
    this.shakeBtn.setAttribute('aria-pressed', 'true');
    this.devToggleBtn = createButton(
      'Dev Tools',
      'pf-dev-toggle',
      'Toggle developer telemetry & sandbox enemy spawners (`)',
    );
    this.devToggleBtn.setAttribute('aria-expanded', 'false');
    this.devToggleBtn.setAttribute('aria-controls', 'pf-dev-drawer');
    toolsRow.append(this.shakeBtn, this.devToggleBtn);
    menuToolsSec.appendChild(toolsRow);

    this.menuPopover.append(
      menuHeader,
      menuMatchSec,
      menuCoopSec,
      menuReplaySec,
      menuToolsSec,
    );

    topActions.append(
      this.pauseBtn,
      this.legendToggleBtn,
      this.muteBtn,
      this.menuToggleBtn,
      this.menuPopover,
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
    this.devDrawer.setAttribute('aria-label', 'Developer telemetry, sandbox controls and timeline');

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

    devControlsRow.append(
      stepGroup,
      createEl('span', 'pf-divider'),
      spawnGroup,
    );

    // --- Compact Subrail: Co-op Player Roster + Slim Expandable Player Timeline Pill ---
    this.coopRosterBar = createEl('aside', 'pf-panel pf-coop-roster');
    this.coopRosterBar.setAttribute('aria-label', 'Co-op team roster');
    this.coopRosterBar.hidden = true;

    this.timelinePillBtn = createEl(
      'button',
      'pf-panel pf-timeline-pill',
      'Timeline · 0:00 · Branch #0',
    );
    this.timelinePillBtn.type = 'button';
    this.timelinePillBtn.title = 'Open linear timeline scrubber, bookmarks & .swmr replay controls';
    this.timelinePillBtn.setAttribute('aria-expanded', 'false');
    this.timelinePillBtn.setAttribute('aria-controls', 'pf-timeline-panel');
    this.timelinePillBtn.dataset['rewound'] = 'false';

    this.timelinePanel = createEl('section', 'pf-panel pf-tactical-rail pf-timeline-panel');
    this.timelinePanel.id = 'pf-timeline-panel';
    this.timelinePanel.dataset['open'] = 'false';
    this.timelinePanel.setAttribute('aria-label', 'Linear match timeline and replay controls');

    const timelineHeader = createEl('div', 'pf-timeline-header');
    const titleWrap = createEl('div', 'pf-timeline-title');
    const scrubberLabel = createEl('label', undefined, 'Timeline');
    scrubberLabel.htmlFor = 'pf-rewind-scrubber';
    this.timelineReadout = createEl('span', 'pf-metric-value', '0:00 / 0:00 · Tick 0 · Branch #0 · Seed 1337');
    this.timelineReadout.setAttribute('translate', 'no');
    titleWrap.append(scrubberLabel, this.timelineReadout);
    this.timelineCloseBtn = createButton('Close', 'pf-btn-sm', 'Close timeline panel (Esc)');
    timelineHeader.append(titleWrap, this.timelineCloseBtn);

    const scrubberRow = createEl('div', 'pf-scrubber-row');
    this.scrubber = createEl('input', 'pf-scrubber');
    this.scrubber.id = 'pf-rewind-scrubber';
    this.scrubber.type = 'range';
    this.scrubber.min = '0';
    this.scrubber.max = '0';
    this.scrubber.step = '1';
    this.scrubber.value = '0';
    this.scrubber.setAttribute('aria-valuetext', '0:00 (Tick 0 of 0), Branch 0');

    this.branchHereBtn = createButton(
      'Branch Here',
      'pf-btn-warn',
      'Rewind & fork timeline at scrubbed tick (lands paused so you can react)',
    );
    this.jumpLiveBtn = createButton(
      'Jump Live',
      'pf-btn-accent',
      'Return to latest recorded tick on active branch',
    );
    this.jumpLiveBtn.disabled = true;

    scrubberRow.append(this.scrubber, this.branchHereBtn, this.jumpLiveBtn);

    const pinsBar = createEl('div', 'pf-timeline-pins-row');
    this.timelineBookmarkBtn = createButton(
      '+ Bookmark',
      'pf-btn-sm',
      'Pin the current timeline tick locally for quick rewind lookup',
    );
    this.timelinePinsRow = createEl('div', 'pf-timeline-pins-row');
    this.timelinePinsRow.setAttribute('aria-label', 'Timeline bookmarks and Safe-Spots');
    pinsBar.append(this.timelineBookmarkBtn, this.timelinePinsRow);

    const timelineFooter = createEl('div', 'pf-timeline-footer');
    const timelineReplayBtns = createEl('div', 'pf-btn-group');
    this.timelineExportBtn = createButton(
      'Export .swmr',
      'pf-btn-sm',
      'Download compact SWMR binary replay (0..currentTick)',
    );
    this.timelineImportBtn = createButton(
      'Import .swmr',
      'pf-btn-sm',
      'Load a local same-version SWMR binary replay for timeline inspection',
    );
    this.timelineReplayHint = createEl('span', 'pf-replay-hint', '');
    this.timelineReplayHint.hidden = true;
    timelineReplayBtns.append(
      this.timelineExportBtn,
      this.timelineImportBtn,
      this.timelineReplayHint,
    );
    this.seekInfoReadout = createEl('span', 'pf-hint', 'Snapshots: 1 · Rewinds land paused');
    timelineFooter.append(timelineReplayBtns, this.seekInfoReadout);

    this.timelinePanel.append(timelineHeader, scrubberRow, pinsBar, timelineFooter);

    const topSubrail = createEl('div', 'pf-top-subrail');
    topSubrail.append(this.coopRosterBar, this.timelinePillBtn);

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
      this.timelinePanel,
      this.devDrawer,
      this.relayAlertBanner,
    );

    // --- Centered Upper-Center Solo Pre-Match Ready-Up Card ---
    this.readyCard = createEl('section', 'pf-panel pf-tactical-rail pf-ready-card');
    this.readyCard.dataset['visible'] = 'false';
    this.readyCard.setAttribute('aria-label', 'Sector pre-match setup');

    const readyHeader = createEl('div', 'pf-ready-header');
    const readyHeading = createEl('h2', 'pf-ready-title', 'Sector Ready');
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
    readyHeader.append(readyHeading, readySeedRow);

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
    for (let i = 0; i < MAP_LAYOUT_OPTIONS.length; i++) {
      const opt = MAP_LAYOUT_OPTIONS[i];
      if (opt === undefined) continue;
      const btn = createButton(opt.label, 'pf-btn-sm', opt.title);
      btn.dataset['layoutId'] = String(opt.id);
      btn.setAttribute('aria-pressed', 'false');
      readyLayoutGroup.appendChild(btn);
      readyLayoutButtons.push({ id: opt.id, btn });
    }
    this.readyLayoutButtons = readyLayoutButtons;
    readyLayoutField.appendChild(readyLayoutGroup);

    readySetupRow.append(readySizeField, readyLayoutField);

    const readyDesc = createEl(
      'p',
      'pf-ready-desc',
      'Wave 1 strikes the North lane in 0:30 (32 Swarmers). Tune map setup, then press Start (Space).',
    );
    this.readyStartBtn = createButton(
      'Start Wave Timer (Space)',
      'pf-btn-accent pf-ready-start-btn',
      'Unlock audio and start the 5:00 wave clock (Space)',
    );
    this.readyCard.append(readyHeader, readySetupRow, readyDesc, this.readyStartBtn);

    // --- Toggleable Non-Colliding 2-Column Field Guide / Map Legend Drawer ---
    this.legendDrawer = createEl('aside', 'pf-panel pf-tactical-rail pf-legend-drawer');
    this.legendDrawer.id = 'pf-legend-drawer';
    this.legendDrawer.dataset['open'] = 'false';
    this.legendDrawer.setAttribute('aria-label', 'Field guide and map legend');

    const legendHeader = createEl('div', 'pf-legend-header');
    const legendHeadingWrap = createEl('div', 'pf-legend-heading-wrap');
    const legendHeading = createEl('h2', 'pf-legend-title', 'Field Guide & Legend');
    this.legendPausePill = createEl('span', 'pf-pill pf-legend-pause-pill', 'Paused while reading');
    this.legendPausePill.dataset['state'] = 'paused';
    this.legendPausePill.hidden = true;
    legendHeadingWrap.append(legendHeading, this.legendPausePill);
    this.legendCloseBtn = createButton('Close', 'pf-btn-sm', 'Close field guide (L or Esc)');
    legendHeader.append(legendHeadingWrap, this.legendCloseBtn);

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
        '15s Warning',
        'Wave rift. Previews the opening North lane early and pulses crimson 15s before each burst.',
      ),
      buildLegendRow(
        createBuildingIconSvg(BUILDING_CORE, 20),
        'Core HQ',
        `${BUILDING_DEFS[BUILDING_CORE].relayRangeTiles}-Tile Power`,
        `Central power origin (${formatInt(BUILDING_DEFS[BUILDING_CORE].maxHp)} HP). Hold for 5:00 to win.`,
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
    addPowerChip('warn', 'Draining', '3–6s backup battery');
    addPowerChip('danger', 'Unpowered', 'Link a Pylon (2)');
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

    this.legendDrawer.append(legendHeader, legendGrid);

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
    const blueprintStrip = createEl('div', 'pf-blueprint-strip');
    blueprintStrip.setAttribute('aria-label', 'Selected blueprint specs');
    blueprintStrip.dataset['touchCue'] = 'false';
    this.blueprintStrip = blueprintStrip;
    const blueprintIdentity = createEl('div', 'pf-blueprint-identity');
    this.blueprintIconSlot = createEl('span', 'pf-blueprint-icon');
    this.blueprintNameEl = createEl('span', 'pf-blueprint-name', '1: Wall');
    this.blueprintCostEl = createEl('span', 'pf-blueprint-cost', '10 cr');
    this.blueprintRoleEl = createEl(
      'span',
      'pf-blueprint-role',
      PLACEABLE_ROLE_META[BUILDING_WALL].shortRole,
    );
    this.blueprintSpecsEl = createEl('span', 'pf-blueprint-specs', formatBlueprintSpecs(BUILDING_WALL));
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
    this.hotbarCard = createEl('div', 'pf-panel pf-hotbar-card');
    this.hotbarCard.setAttribute('role', 'tooltip');
    this.hotbarCard.dataset['visible'] = 'false';
    this.hotbarCard.dataset['category'] = 'infra';
    const hcTop = createEl('div', 'pf-hotbar-card-top');
    this.hotbarCardCat = createEl('span', 'pf-hotbar-card-cat', 'INFRA');
    this.hotbarCardKey = createEl('kbd', 'pf-kbd', 'Key 1');
    this.hotbarCardKey.setAttribute('translate', 'no');
    hcTop.append(this.hotbarCardCat, this.hotbarCardKey);
    const hcHead = createEl('div', 'pf-hotbar-card-head');
    const hcIdent = createEl('div', 'pf-hotbar-card-ident');
    this.hotbarCardIcon = createEl('span', 'pf-blueprint-icon');
    this.hotbarCardTitle = createEl('h3', 'pf-hotbar-card-title', '');
    hcIdent.append(this.hotbarCardIcon, this.hotbarCardTitle);
    this.hotbarCardCost = createEl('span', 'pf-blueprint-cost', '');
    hcHead.append(hcIdent, this.hotbarCardCost);
    this.hotbarCardStats = createEl('dl', 'pf-hotbar-card-stats');
    this.hotbarCardDesc = createEl('p', 'pf-hotbar-card-desc', '');
    this.hotbarCard.append(
      hcTop,
      hcHead,
      this.hotbarCardStats,
      this.hotbarCardDesc,
    );

    // --- Native Modal <dialog> for Victory / Defeat Flow ---
    this.matchDialog = createEl('dialog', 'pf-match-dialog');
    this.matchDialog.setAttribute('aria-labelledby', 'pf-match-title');

    this.matchTitleEl = createEl('h2', 'pf-match-title', 'VICTORY');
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
    this.matchSeedVal.setAttribute('translate', 'no');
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
    this.continueDialogBtn = continueBtn;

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
      this.readyCard,
      this.legendDrawer,
      this.inspectorCard,
      bottomStack,
      this.hotbarCard,
      this.tileLiveRegion,
      this.unaffordableHintEl,
      controlsPopover,
      this.matchDialog,
    );
    this.hostElement.appendChild(this.layer);
    this.updateBlueprintStrip('place', BUILDING_WALL, 500);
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
    return this.menuPopoverOpen || isPopoverCurrentlyOpen(this.menuPopover);
  }

  public setCoopRoomDraft(roomId: string): void {
    if (roomId.trim().length > 0) {
      this.coopRoomInput.value = roomId.trim();
    }
  }

  public setCoopSpectatorDraft(spectator: boolean): void {
    this.coopSpectatorCheck.checked = spectator;
  }

  public buildCoopJoinIntent(
    overrideRoomId?: string,
    overrideSpectator?: boolean,
  ): CoopJoinIntent {
    const roomId = (overrideRoomId ?? this.coopRoomInput.value).trim();
    const rawCount = Number.parseInt(this.coopSizeSelect.value || '2', 10);
    const playerCount = Number.isFinite(rawCount)
      ? Math.max(MIN_COOP_TEAM_SIZE, Math.min(MAX_PLAYER_COUNT, rawCount))
      : MIN_COOP_TEAM_SIZE;
    const spectator = overrideSpectator ?? this.coopSpectatorCheck.checked;
    const cleanName = sanitizeDisplayName(this.coopNameInput.value);
    writePersistedDisplayName(this.coopNameInput.value);
    return {
      roomId,
      playerCount,
      spectator,
      ...(cleanName !== null ? { displayName: cleanName } : {}),
    };
  }

  public isAnyPopoverOpen(): boolean {
    return (
      this.isMenuPopoverOpen() || isPopoverCurrentlyOpen(this.controlsPopover)
    );
  }

  public isLegendDrawerOpen(): boolean {
    return this.legendDrawerOpen;
  }

  public setLegendDrawerOpen(open: boolean): void {
    if (this.legendDrawerOpen === open) {
      return;
    }
    if (open) {
      this.legendReturnFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.legendDrawerOpen = true;
      this.legendDrawer.dataset['open'] = 'true';
      this.legendToggleBtn.setAttribute('aria-expanded', 'true');
      setDataIfChanged(this.readyCard, 'visible', 'false');
      this.callbacks.onLegendOpenChange?.(true);
      this.legendCloseBtn.focus({ preventScroll: true });
      return;
    }

    this.legendDrawerOpen = false;
    this.legendDrawer.dataset['open'] = 'false';
    this.legendToggleBtn.setAttribute('aria-expanded', 'false');
    this.callbacks.onLegendOpenChange?.(false);

    const returnTarget = this.legendReturnFocusEl;
    this.legendReturnFocusEl = null;
    if (
      returnTarget !== null &&
      returnTarget !== document.body &&
      returnTarget !== document.documentElement &&
      returnTarget.isConnected &&
      !returnTarget.hasAttribute('disabled')
    ) {
      returnTarget.focus({ preventScroll: true });
    } else if (this.legendDrawer.contains(document.activeElement)) {
      this.legendCloseBtn.blur();
    }
  }

  public toggleLegendDrawer(): void {
    this.setLegendDrawerOpen(!this.legendDrawerOpen);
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
      this.devToggleBtn.setAttribute('aria-expanded', 'true');
      if (this.lastSnapshot !== null) {
        this.updateDevDrawer(this.lastSnapshot);
      }
      return;
    }

    this.devDrawerOpen = false;
    this.devDrawer.dataset['open'] = 'false';
    this.devToggleBtn.setAttribute('aria-expanded', 'false');
    const returnTarget = this.devReturnFocusEl;
    this.devReturnFocusEl = null;
    restoreFocusSafe(returnTarget, this.devDrawer);
  }

  public toggleDevDrawer(): void {
    this.setDevDrawerOpen(!this.devDrawerOpen);
  }

  public isTimelineOpen(): boolean {
    return this.timelineOpen;
  }

  public setTimelineOpen(open: boolean): void {
    if (this.timelineOpen === open) {
      return;
    }
    if (open) {
      this.timelineReturnFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.timelineOpen = true;
      this.timelinePanel.dataset['open'] = 'true';
      this.timelinePillBtn.setAttribute('aria-expanded', 'true');
      if (this.lastSnapshot !== null) {
        this.updateTimelinePanel(this.lastSnapshot);
      }
      this.scrubber.focus({ preventScroll: true });
      return;
    }

    this.timelineOpen = false;
    this.timelinePanel.dataset['open'] = 'false';
    this.timelinePillBtn.setAttribute('aria-expanded', 'false');
    const returnTarget = this.timelineReturnFocusEl;
    this.timelineReturnFocusEl = null;
    restoreFocusSafe(returnTarget, this.timelinePanel);
  }

  public toggleTimelinePanel(): void {
    this.setTimelineOpen(!this.timelineOpen);
  }

  public clearTimelineBookmarks(): void {
    if (this.localBookmarks.length === 0) {
      return;
    }
    this.localBookmarks = [];
    this.lastPinsKey = '';
    if (this.timelineOpen && this.lastSnapshot !== null) {
      this.updateTimelinePins(this.lastSnapshot);
    }
  }

  public isHotbarCardVisible(): boolean {
    return this.hotbarCardVisible;
  }

  public hideHotbarCard(): void {
    this.clearHotbarCardTimers();
    this.hotbarCardVisible = false;
    this.hotbarCardTarget = null;
    setDataIfChanged(this.hotbarCard, 'visible', 'false');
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
    this.errorBanner.textContent = message;
    this.errorBanner.dataset['visible'] = 'true';
  }

  public setTileInspection(
    inspection: TileInspection | null,
    source: TileInspectSource = 'pointer',
  ): void {
    if (this.disposed) return;
    if (inspection === null || this.matchDialog.open) {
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
    if (feedback === null || feedback.message.length === 0 || this.matchDialog.open) {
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
    const minTick = tel?.minReplayableTick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const paused = tel?.paused ?? snapshot.soloReadyPending;
    const isRewound = tick < maxTick;

    this.lastKnownTick = tick;
    this.lastKnownMinTick = minTick;
    this.lastKnownMaxTick = maxTick;

    setTextIfChanged(this.backendPill, snapshot.backendName);

    const isReadyGate =
      snapshot.soloReadyPending &&
      paused &&
      tick === 0 &&
      !isRewound &&
      snapshot.matchStatus === MATCH_STATUS_ACTIVE;
    const activeUnits = tel?.activeUnits ?? 0;

    const topCoop = snapshot.coopState;
    const isCoopConnected = topCoop?.phase === 'connected';
    const isSpectating = isCoopConnected && topCoop?.role === 'spectator';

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
      isReadyGate && !this.legendDrawerOpen && !this.matchDialog.open;
    if (!showReadyCard && this.readyCard.contains(document.activeElement)) {
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        active.blur();
      }
    }
    setDataIfChanged(this.readyCard, 'visible', showReadyCard ? 'true' : 'false');
    if (showReadyCard) {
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
    }

    const branchId = tel?.branchId ?? 0;
    const pillSuffix = isRewound ? ' · Rewind' : '';
    setTextIfChanged(
      this.timelinePillBtn,
      `Timeline · ${formatMatchClock(tick)} · Branch #${branchId}${pillSuffix}`,
    );
    setDataIfChanged(
      this.timelinePillBtn,
      'rewound',
      isRewound ? 'true' : 'false',
    );
    if (snapshot.seed !== this.prevSeedSynced) {
      this.prevSeedSynced = snapshot.seed;
      const maxForReadout = maxTick >= 0 ? maxTick : 0;
      setTextIfChanged(
        this.timelineReadout,
        `${formatMatchClock(tick)} / ${formatMatchClock(maxForReadout)} · Tick ${formatInt(tick)} · Branch #${branchId} · Seed ${snapshot.seed}`,
      );
    }

    const showLegendPausePill = this.legendDrawerOpen && snapshot.pausedByLegend;
    if (this.legendPausePill.hidden !== !showLegendPausePill) {
      this.legendPausePill.hidden = !showLegendPausePill;
    }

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

    // Dynamic action button label ("Start (Space)" <-> "Pause" <-> "Play (Space)" <-> "Spectating")
    const nextPauseBtnMode: 'ready' | 'paused' | 'live' | 'spectator' =
      isSpectating
        ? 'spectator'
        : isReadyGate
          ? 'ready'
          : paused
            ? 'paused'
            : 'live';
    if (this.pauseBtn.disabled !== isSpectating) {
      this.pauseBtn.disabled = isSpectating;
    }
    if (nextPauseBtnMode !== this.prevPauseBtnMode) {
      this.prevPauseBtnMode = nextPauseBtnMode;
      this.pauseBtn.textContent =
        nextPauseBtnMode === 'spectator'
          ? 'Spectating'
          : nextPauseBtnMode === 'ready'
            ? 'Start (Space)'
            : nextPauseBtnMode === 'paused'
              ? 'Play (Space)'
              : 'Pause';
      this.pauseBtn.title =
        nextPauseBtnMode === 'spectator'
          ? 'Spectator mode is read-only'
          : nextPauseBtnMode === 'ready'
            ? 'Start wave timer (Space)'
            : nextPauseBtnMode === 'paused'
              ? 'Resume simulation (Space)'
              : 'Pause simulation (Space)';
      setDataIfChanged(
        this.pauseBtn,
        'paused',
        nextPauseBtnMode === 'ready' || nextPauseBtnMode === 'paused'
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
        if (entry.btn.disabled !== isSpectating) {
          entry.btn.disabled = isSpectating;
        }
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
      if (this.eraseToolBtn.disabled !== isSpectating) {
        this.eraseToolBtn.disabled = isSpectating;
      }
      setAttrIfChanged(
        this.eraseToolBtn,
        'aria-pressed',
        !isSpectating && snapshot.activeTool === 'remove' ? 'true' : 'false',
      );
      if (this.blueprintInspectBtn.disabled !== isSpectating) {
        this.blueprintInspectBtn.disabled = isSpectating;
      }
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
    const isRemote = tel?.clockMode === 'remote';
    const effectiveMin = isRemote ? 0 : minTick;
    const effectiveMax = maxTick >= effectiveMin ? maxTick : effectiveMin;
    const topProposal = topCoop?.rewindProposal ?? null;
    if (topCoop !== undefined && isCoopConnected && topProposal !== null) {
      const proposerName = resolveHudPlayerName(topCoop, topProposal.proposerSlot);
      const reasonLabel = formatRewindReasonLabel(topProposal.reason);
      const votedCount = countBits32(topProposal.votedMask);
      const declinedCount = countBits32(topProposal.declinedMask ?? 0);
      const declineSuffix =
        declinedCount > 0 ? ` · ${declinedCount} declined` : '';
      const isProposer = topCoop.slot === topProposal.proposerSlot;
      const localVoted =
        topCoop.slot >= 1 &&
        (topProposal.votedMask & (1 << (topCoop.slot - 1))) !== 0;
      const localDeclined =
        topCoop.slot >= 1 &&
        ((topProposal.declinedMask ?? 0) & (1 << (topCoop.slot - 1))) !== 0;

      this.coopRewindBar.hidden = false;
      setTextIfChanged(
        this.coopRewindText,
        `${proposerName} requested rewind to ${formatMatchClock(topProposal.targetTick)} (${reasonLabel}) · ${votedCount}/${topProposal.votesRequired} votes${declineSuffix} · lands paused.`,
      );

      if (topCoop.role === 'spectator') {
        this.topApproveRewindBtn.hidden = true;
        this.topCancelRewindBtn.hidden = true;
      } else {
        this.topApproveRewindBtn.hidden = isProposer;
        if (!isProposer) {
          if (this.topApproveRewindBtn.disabled !== localVoted) {
            this.topApproveRewindBtn.disabled = localVoted;
          }
          setTextIfChanged(
            this.topApproveRewindBtn,
            localVoted ? 'Approved' : 'Approve Rewind',
          );
        }
        this.topCancelRewindBtn.hidden = false;
        const cancelDisabled = !isProposer && localDeclined;
        if (this.topCancelRewindBtn.disabled !== cancelDisabled) {
          this.topCancelRewindBtn.disabled = cancelDisabled;
        }
        setTextIfChanged(
          this.topCancelRewindBtn,
          isProposer ? 'Cancel Rewind' : localDeclined ? 'Declined' : 'Decline',
        );
        if (!localVoted && !localDeclined && this.matchDialog.open) {
          this.dismissedOutcome = snapshot.matchStatus;
          this.matchDialog.close();
        }
      }
    } else if (!this.coopRewindBar.hidden) {
      this.coopRewindBar.hidden = true;
    }

    const safeSpot = topCoop?.latestSafeSpots[0];
    const hasSafeSpot =
      safeSpot !== undefined &&
      topCoop !== undefined &&
      isCoopConnected &&
      topCoop.role !== 'spectator' &&
      safeSpot.tick <= effectiveMax;
    const desyncAlert = topCoop?.desyncAlert ?? null;

    if (hasSafeSpot) {
      this.latestSafeSpotTick = safeSpot.tick;
      this.latestSafeSpotId = safeSpot.id;
    } else {
      this.latestSafeSpotTick = -1;
      this.latestSafeSpotId = 0;
    }

    const isDisconnectedRemote =
      topCoop !== undefined &&
      topCoop.phase === 'error' &&
      isRemote;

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
      this.topSafeSpotBtn.hidden = !hasSafeSpot;
      this.topDismissSafeSpotBtn.hidden = true;
      this.topRejoinCoopBtn.hidden = !isDisconnectedRemote || topCoop.roomId === null;
      this.topReturnSoloBtn.hidden = !isDisconnectedRemote;
      if (hasSafeSpot) {
        setTextIfChanged(
          this.topSafeSpotBtn,
          `Safe-Spot (${formatMatchClock(safeSpot.tick)})`,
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
    } else if (hasSafeSpot && topCoop !== undefined) {
      this.coopAlertBar.hidden = false;
      setDataIfChanged(this.coopAlertBar, 'tone', 'warn');
      setTextIfChanged(
        this.coopAlertText,
        formatSafeSpotNotice(topCoop, safeSpot),
      );
      this.topSafeSpotBtn.hidden = false;
      setTextIfChanged(
        this.topSafeSpotBtn,
        `Rewind to Safe-Spot (${formatMatchClock(safeSpot.tick)})`,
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

    if (this.menuPopoverOpen) {
      this.updateMenuPopover(snapshot);
    }

    if (this.timelineOpen) {
      this.updateTimelinePanel(snapshot);
    }

    if (this.devDrawerOpen) {
      this.updateDevDrawer(snapshot);
    }

    if (this.hotbarCardVisible && this.hotbarCardTarget !== null) {
      this.renderHotbarCardContent(this.hotbarCardTarget, effectiveCredits);
    }

    this.syncMatchOverlay(snapshot, phaseDef.label, clampedTick, durationTicks);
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

  private syncReplayButtons(snapshot: DevHudSnapshot): void {
    const tel = snapshot.telemetry;
    const minTick = tel?.minReplayableTick ?? 0;
    const isRemote = tel?.clockMode === 'remote';
    const coop = snapshot.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const canLateCoopExport =
      isRemote && isCoopConnected && coop?.roomId !== null && coop?.roomId !== undefined;

    const exportDisabled = minTick > 0 && !canLateCoopExport;
    const importDisabled = isRemote;

    const exportTitle = exportDisabled
      ? 'Export unavailable: session started mid-match without an active Co-op history connection'
      : minTick > 0 && canLateCoopExport
        ? 'Fetch full tick-0 Co-op command history and download verifiable .swmr replay'
        : 'Download compact SWMR binary replay (0..currentTick)';
    const importTitle = importDisabled
      ? 'Leave Co-op room to import a local .swmr replay'
      : 'Load a local same-version SWMR binary replay for timeline inspection';

    let hintText = '';
    if (exportDisabled && importDisabled) {
      hintText = 'Reconnect to Co-op to export, or return to Solo to import a .swmr replay.';
    } else if (exportDisabled) {
      hintText = 'Export requires tick-0 history or an active Co-op room connection.';
    } else if (importDisabled) {
      hintText =
        minTick > 0
          ? 'Late-joiner export fetches full tick-0 history · Leave Co-op to import.'
          : 'Leave Co-op room to import a local .swmr replay.';
    }

    const exportBtns = [this.exportReplayBtn, this.timelineExportBtn];
    for (let i = 0; i < exportBtns.length; i++) {
      const btn = exportBtns[i];
      if (btn === undefined) continue;
      if (btn.disabled !== exportDisabled) btn.disabled = exportDisabled;
      if (btn.title !== exportTitle) btn.title = exportTitle;
    }

    const importBtns = [this.importReplayBtn, this.timelineImportBtn];
    for (let i = 0; i < importBtns.length; i++) {
      const btn = importBtns[i];
      if (btn === undefined) continue;
      if (btn.disabled !== importDisabled) btn.disabled = importDisabled;
      if (btn.title !== importTitle) btn.title = importTitle;
    }

    const hints = [this.menuReplayHint, this.timelineReplayHint];
    for (let i = 0; i < hints.length; i++) {
      const hint = hints[i];
      if (hint === undefined) continue;
      const shouldHide = hintText.length === 0;
      if (hint.hidden !== shouldHide) hint.hidden = shouldHide;
      if (!shouldHide) setTextIfChanged(hint, hintText);
    }
  }

  private updateMenuPopover(snapshot: DevHudSnapshot): void {
    const tel = snapshot.telemetry;
    const minTick = tel?.minReplayableTick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const isRemote = tel?.clockMode === 'remote';
    const effectiveMin = isRemote ? 0 : minTick;
    const effectiveMax = maxTick >= effectiveMin ? maxTick : effectiveMin;

    setTextIfChanged(this.menuSeedVal, `Seed ${snapshot.seed}`);

    const coop = snapshot.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const isCoopNonHost = isCoopConnected && coop?.role !== 'host';
    const hostOnlyHint =
      'Host-only in Co-op (use Leave Co-op below to start a local Solo session)';

    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      setAttrIfChanged(
        entry.btn,
        'aria-pressed',
        snapshot.presetId === entry.id ? 'true' : 'false',
      );
      if (entry.btn.disabled !== isCoopNonHost) {
        entry.btn.disabled = isCoopNonHost;
      }
      entry.btn.title = isCoopNonHost ? hostOnlyHint : entry.defaultTitle;
    }

    for (let i = 0; i < this.menuLayoutButtons.length; i++) {
      const entry = this.menuLayoutButtons[i];
      if (entry === undefined) continue;
      setAttrIfChanged(
        entry.btn,
        'aria-pressed',
        snapshot.mapLayoutId === entry.id ? 'true' : 'false',
      );
      if (entry.btn.disabled !== isCoopNonHost) {
        entry.btn.disabled = isCoopNonHost;
      }
      entry.btn.title = isCoopNonHost ? hostOnlyHint : entry.defaultTitle;
    }

    if (this.menuRetrySeedBtn.disabled !== isCoopNonHost) {
      this.menuRetrySeedBtn.disabled = isCoopNonHost;
    }
    this.menuRetrySeedBtn.title = isCoopNonHost
      ? hostOnlyHint
      : isCoopConnected
        ? 'Reset Co-op room to 0:00 on the current seed (Host)'
        : 'Restart the current canyon seed from 0:00';

    if (this.resetBtn.disabled !== isCoopNonHost) {
      this.resetBtn.disabled = isCoopNonHost;
    }
    this.resetBtn.title = isCoopNonHost
      ? hostOnlyHint
      : isCoopConnected
        ? 'Reset Co-op room onto a fresh deterministic seed (Host)'
        : 'Generate a fresh deterministic canyon seed';

    this.syncReplayButtons(snapshot);

    setAttrIfChanged(
      this.shakeBtn,
      'aria-pressed',
      snapshot.shakeEnabled ? 'true' : 'false',
    );
    setAttrIfChanged(
      this.devToggleBtn,
      'aria-expanded',
      this.devDrawerOpen ? 'true' : 'false',
    );

    if (coop !== undefined) {
      const activeOrConnecting =
        coop.phase === 'connecting' || isCoopConnected;
      setTextIfChanged(
        this.coopConnectBtn,
        activeOrConnecting
          ? 'Leave Co-op'
          : this.coopSpectatorCheck.checked
            ? 'Watch Co-op'
            : 'Join Co-op',
      );
      if (this.coopRoomInput.disabled !== activeOrConnecting) {
        this.coopRoomInput.disabled = activeOrConnecting;
      }
      if (this.coopNameInput.disabled !== activeOrConnecting) {
        this.coopNameInput.disabled = activeOrConnecting;
      }
      if (this.coopSizeSelect.disabled !== activeOrConnecting) {
        this.coopSizeSelect.disabled = activeOrConnecting;
      }
      if (this.coopSpectatorCheck.disabled !== activeOrConnecting) {
        this.coopSpectatorCheck.disabled = activeOrConnecting;
      }
      if (
        isCoopConnected &&
        String(coop.config.playerCount) !== this.coopSizeSelect.value &&
        coop.config.playerCount >= MIN_COOP_TEAM_SIZE
      ) {
        this.coopSizeSelect.value = String(coop.config.playerCount);
      }
      if (coop.roomId !== null && document.activeElement !== this.coopRoomInput) {
        if (this.coopRoomInput.value !== coop.roomId) {
          this.coopRoomInput.value = coop.roomId;
        }
      }

      let statusText = 'Offline · Solo 20Hz Clock';
      if (coop.phase === 'connecting') {
        statusText = `Connecting to “${coop.roomId ?? ''}”…`;
      } else if (isCoopConnected) {
        const localName =
          coop.role === 'spectator'
            ? 'Spectator (Read-Only)'
            : `${resolveHudPlayerName(coop, coop.slot)} (#${coop.slot} ${coop.role ?? 'player'})`;
        const watcherSuffix =
          coop.spectatorCount > 0 ? ` · +${coop.spectatorCount} watching` : '';
        statusText = `Room “${coop.roomId ?? ''}” · ${localName} · ${coop.connectedPlayerCount}/${coop.config.playerCount} online${watcherSuffix}`;
      } else if (coop.phase === 'error' || coop.lastError !== null) {
        statusText = coop.lastError ?? 'Co-op connection error';
      }
      setTextIfChanged(this.coopStatusReadout, statusText);

      const proposal = coop.rewindProposal;
      if (proposal !== null && isCoopConnected && coop.role !== 'spectator') {
        const isProposer = coop.slot === proposal.proposerSlot;
        const localVoted =
          coop.slot >= 1 &&
          (proposal.votedMask & (1 << (coop.slot - 1))) !== 0;
        const localDeclined =
          coop.slot >= 1 &&
          ((proposal.declinedMask ?? 0) & (1 << (coop.slot - 1))) !== 0;

        this.coopApproveRewindBtn.hidden = isProposer;
        if (!isProposer) {
          if (this.coopApproveRewindBtn.disabled !== localVoted) {
            this.coopApproveRewindBtn.disabled = localVoted;
          }
          setTextIfChanged(
            this.coopApproveRewindBtn,
            localVoted
              ? `Approved (${formatMatchClock(proposal.targetTick)})`
              : `Approve Rewind (${formatMatchClock(proposal.targetTick)})`,
          );
        }

        this.coopCancelRewindBtn.hidden = false;
        const cancelDisabled = !isProposer && localDeclined;
        if (this.coopCancelRewindBtn.disabled !== cancelDisabled) {
          this.coopCancelRewindBtn.disabled = cancelDisabled;
        }
        setTextIfChanged(
          this.coopCancelRewindBtn,
          isProposer ? 'Cancel Rewind' : localDeclined ? 'Declined' : 'Decline',
        );
      } else {
        this.coopApproveRewindBtn.hidden = true;
        this.coopCancelRewindBtn.hidden = true;
      }

      const safeSpot = coop.latestSafeSpots[0];
      if (
        safeSpot !== undefined &&
        isCoopConnected &&
        coop.role !== 'spectator' &&
        safeSpot.tick <= effectiveMax
      ) {
        this.latestSafeSpotTick = safeSpot.tick;
        this.latestSafeSpotId = safeSpot.id;
        this.coopSafeSpotBtn.hidden = false;
        setTextIfChanged(
          this.coopSafeSpotBtn,
          `Safe-Spot (${formatMatchClock(safeSpot.tick)})`,
        );
      } else {
        this.coopSafeSpotBtn.hidden = true;
      }

      this.coopBugBundleBtn.hidden =
        !isCoopConnected && coop.desyncAlert === null;
    }
  }

  private updateTimelinePins(snapshot: DevHudSnapshot): void {
    const tel = snapshot.telemetry;
    const isRemote = tel?.clockMode === 'remote';
    const minTick = tel?.minReplayableTick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const effectiveMin = isRemote ? 0 : minTick;
    const effectiveMax = maxTick >= effectiveMin ? maxTick : effectiveMin;
    const coop = snapshot.coopState;
    const canCoopPin =
      coop !== undefined &&
      coop.phase === 'connected' &&
      coop.role !== 'spectator';

    // Prune bookmarks outside current branch bounds
    if (this.localBookmarks.length > 0) {
      const pruned = this.localBookmarks.filter(
        (t) => t >= effectiveMin && t <= effectiveMax,
      );
      if (pruned.length !== this.localBookmarks.length) {
        this.localBookmarks = pruned;
      }
    }

    const safeSpots = canCoopPin
      ? coop.latestSafeSpots.filter((s) => s.tick <= effectiveMax)
      : [];
    const pinsKey = `${safeSpots.map((s) => `${s.id}:${s.tick}`).join(',')}|${this.localBookmarks.join(',')}`;
    if (pinsKey === this.lastPinsKey) {
      return;
    }
    this.lastPinsKey = pinsKey;
    this.timelinePinsRow.replaceChildren();

    for (let i = 0; i < safeSpots.length; i++) {
      const spot = safeSpots[i];
      if (spot === undefined) continue;
      const chip = createEl('span', 'pf-timeline-pin-chip');
      chip.dataset['kind'] = 'safespot';
      const jumpBtn = createEl(
        'button',
        'pf-timeline-pin-jump',
        `Safe-Spot ${formatMatchClock(spot.tick)}`,
      );
      jumpBtn.type = 'button';
      jumpBtn.title = `Propose co-op rewind to Safe-Spot at ${formatMatchClock(spot.tick)} (${spot.reason})`;
      jumpBtn.addEventListener('click', () => {
        this.callbacks.onBranchAtTick(spot.tick, 'safe_spot');
      });
      chip.appendChild(jumpBtn);
      this.timelinePinsRow.appendChild(chip);
    }

    for (let i = 0; i < this.localBookmarks.length; i++) {
      const bmTick = this.localBookmarks[i];
      if (bmTick === undefined) continue;
      const chip = createEl('span', 'pf-timeline-pin-chip');
      chip.dataset['kind'] = 'bookmark';
      const jumpBtn = createEl(
        'button',
        'pf-timeline-pin-jump',
        `Pin ${formatMatchClock(bmTick)}`,
      );
      jumpBtn.type = 'button';
      jumpBtn.title = `Jump scrubber to bookmarked tick ${formatInt(bmTick)} (${formatMatchClock(bmTick)})`;
      jumpBtn.addEventListener('click', () => {
        this.scrubber.value = String(bmTick);
        this.syncSliderCssVars();
        if (this.lastSnapshot?.telemetry?.clockMode === 'remote') {
          this.pendingRemoteScrubTick = bmTick;
        }
        this.callbacks.onSeekTick(bmTick);
      });
      const delBtn = createEl('button', 'pf-timeline-pin-del', '×');
      delBtn.type = 'button';
      delBtn.setAttribute('aria-label', `Remove bookmark at ${formatMatchClock(bmTick)}`);
      delBtn.addEventListener('click', () => {
        this.localBookmarks = this.localBookmarks.filter((t) => t !== bmTick);
        this.lastPinsKey = '';
        if (this.lastSnapshot !== null) {
          this.updateTimelinePins(this.lastSnapshot);
        }
      });
      chip.append(jumpBtn, delBtn);
      this.timelinePinsRow.appendChild(chip);
    }
  }

  private updateTimelinePanel(snapshot: DevHudSnapshot): void {
    const tel = snapshot.telemetry;
    const tick = tel?.tick ?? 0;
    const minTick = tel?.minReplayableTick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const branchId = tel?.branchId ?? 0;
    const isRewound = tick < maxTick;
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
    const parsedScrub = Number.parseInt(this.scrubber.value, 10);
    const scrubbedTick = Number.isFinite(parsedScrub) ? parsedScrub : tick;
    setAttrIfChanged(
      this.scrubber,
      'aria-valuetext',
      `${formatMatchClock(scrubbedTick)} (Tick ${formatInt(scrubbedTick)} of ${formatInt(effectiveMax)}), Branch ${branchId}`,
    );
    this.syncSliderCssVars();

    setTextIfChanged(
      this.timelineReadout,
      `${formatMatchClock(scrubbedTick)} / ${formatMatchClock(effectiveMax)} · Tick ${formatInt(tick)} · Branch #${branchId} · Seed ${snapshot.seed}`,
    );
    if (tel !== null) {
      const seekSummary =
        tel.lastSeekTicks > 0
          ? ` · Seek ${formatInt(tel.lastSeekTicks)}t (${tel.lastSeekMs.toFixed(1)} ms)`
          : '';
      setTextIfChanged(
        this.seekInfoReadout,
        `Snapshots: ${formatInt(tel.snapshotCount)} · Rewinds land paused${seekSummary}`,
      );
    }

    const coop = snapshot.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const branchDisabled =
      effectiveMax === 0 || (isRemote && (!isCoopConnected || coop.role === 'spectator'));
    if (this.branchHereBtn.disabled !== branchDisabled) {
      this.branchHereBtn.disabled = branchDisabled;
    }
    const jumpDisabled = !isRewound && this.pendingRemoteScrubTick === null;
    if (this.jumpLiveBtn.disabled !== jumpDisabled) {
      this.jumpLiveBtn.disabled = jumpDisabled;
    }
    if (this.timelineBookmarkBtn.disabled !== (effectiveMax === 0)) {
      this.timelineBookmarkBtn.disabled = effectiveMax === 0;
    }

    this.syncReplayButtons(snapshot);
    this.updateTimelinePins(snapshot);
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

    if (this.stepBtn.disabled !== isRemote) {
      this.stepBtn.disabled = isRemote;
    }
  }

  private clearHotbarCardTimers(): void {
    if (this.hotbarCardShowTimer !== null) {
      window.clearTimeout(this.hotbarCardShowTimer);
      this.hotbarCardShowTimer = null;
    }
    if (this.hotbarCardHideTimer !== null) {
      window.clearTimeout(this.hotbarCardHideTimer);
      this.hotbarCardHideTimer = null;
    }
  }

  private scheduleShowHotbarCard(
    anchor: HTMLButtonElement,
    target: HotbarHoverTarget,
    immediate: boolean,
  ): void {
    if (this.disposed || this.matchDialog.open) return;
    if (this.hotbarCardHideTimer !== null) {
      window.clearTimeout(this.hotbarCardHideTimer);
      this.hotbarCardHideTimer = null;
    }
    const openNow = (): void => {
      this.hotbarCardShowTimer = null;
      if (this.disposed || this.matchDialog.open) return;
      this.hotbarCardTarget = target;
      const snap = this.lastSnapshot;
      const reservedCredits = Math.max(0, Math.trunc(snap?.reservedCredits ?? 0));
      const effectiveCredits = Math.max(0, (snap?.credits ?? 500) - reservedCredits);
      this.renderHotbarCardContent(target, effectiveCredits);
      this.positionHotbarCard(anchor);
      this.hotbarCardVisible = true;
      setDataIfChanged(this.hotbarCard, 'visible', 'true');
    };
    // 0ms swap when card is already open (adjacent button hover) or on keyboard focus
    if (immediate || this.hotbarCardVisible) {
      if (this.hotbarCardShowTimer !== null) {
        window.clearTimeout(this.hotbarCardShowTimer);
        this.hotbarCardShowTimer = null;
      }
      openNow();
      return;
    }
    if (this.hotbarCardShowTimer !== null) {
      window.clearTimeout(this.hotbarCardShowTimer);
    }
    this.hotbarCardShowTimer = window.setTimeout(openNow, HOTBAR_CARD_SHOW_DELAY_MS);
  }

  private scheduleHideHotbarCard(): void {
    if (this.hotbarCardShowTimer !== null) {
      window.clearTimeout(this.hotbarCardShowTimer);
      this.hotbarCardShowTimer = null;
    }
    if (!this.hotbarCardVisible) return;
    if (this.hotbarCardHideTimer !== null) {
      window.clearTimeout(this.hotbarCardHideTimer);
    }
    this.hotbarCardHideTimer = window.setTimeout(() => {
      this.hotbarCardHideTimer = null;
      this.hideHotbarCard();
    }, HOTBAR_CARD_HIDE_DELAY_MS);
  }

  private positionHotbarCard(anchor: HTMLButtonElement): void {
    const anchorRect = anchor.getBoundingClientRect();
    const cardW = this.hotbarCard.offsetWidth || 312;
    const cardH = this.hotbarCard.offsetHeight || 168;
    const margin = 12;
    const rawLeft = anchorRect.left + anchorRect.width * 0.5 - cardW * 0.5;
    const left = Math.round(
      Math.max(margin, Math.min(window.innerWidth - cardW - margin, rawLeft)),
    );
    const top = Math.round(Math.max(margin, anchorRect.top - cardH - 10));
    this.hotbarCard.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  private renderHotbarCardContent(
    target: HotbarHoverTarget,
    credits: number,
  ): void {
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
    if (nextKey === this.hotbarCardSpecKey) {
      return;
    }
    this.hotbarCardSpecKey = nextKey;

    const stats: Array<{ readonly label: string; readonly value: string; readonly tone?: string }> = [];

    if (target.kind === 'building') {
      const id = target.buildingId;
      const def = BUILDING_DEFS[id];
      const roleMeta = PLACEABLE_ROLE_META[id];
      const affordable = credits >= def.buildCost;
      const category = def.isTurret ? 'turrets' : 'infra';

      setDataIfChanged(this.hotbarCard, 'category', category);
      setTextIfChanged(this.hotbarCardCat, def.isTurret ? 'TURRETS' : 'INFRA');
      setTextIfChanged(this.hotbarCardKey, `Key ${def.hotkey}`);
      this.hotbarCardIcon.replaceChildren(createBuildingIconSvg(id, 22));
      setTextIfChanged(this.hotbarCardTitle, def.label);
      setTextIfChanged(
        this.hotbarCardCost,
        affordable ? `${formatInt(def.buildCost)} cr` : `Need ${formatInt(def.buildCost)} cr`,
      );
      setDataIfChanged(this.hotbarCardCost, 'mode', 'build');
      setDataIfChanged(this.hotbarCardCost, 'affordable', affordable ? 'true' : 'false');

      const turretDef = getTurretDef(id);
      if (turretDef !== null) {
        stats.push(
          { label: 'Damage', value: formatInt(turretDef.damage), tone: 'accent' },
          { label: 'Fire Rate', value: formatShotsPerSec(turretDef.fireIntervalTicks) },
          { label: 'Range', value: `${turretDef.rangeTiles} tiles` },
        );
        if (turretDef.armorPierce > 0) {
          stats.push({ label: 'Armor Pierce', value: formatInt(turretDef.armorPierce), tone: 'ok' });
        } else if (turretDef.splashRadiusQ10 > 0) {
          stats.push({ label: 'Splash Cap', value: `${formatInt(turretDef.splashMaxTargets)} foes`, tone: 'warn' });
        } else if (turretDef.chainCount > 0) {
          stats.push({ label: 'Arc Chain', value: `${formatInt(turretDef.chainCount + 1)} + Slow`, tone: 'accent' });
        } else {
          stats.push({ label: 'HP / Refund', value: `${formatInt(def.maxHp)} / +${formatInt(def.refundCredits)}` });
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
      setTextIfChanged(this.hotbarCardDesc, roleMeta.summary);
    } else if (target.tool === 'erase') {
      setDataIfChanged(this.hotbarCard, 'category', 'erase');
      setTextIfChanged(this.hotbarCardCat, 'TOOLS · DISMANTLE');
      setTextIfChanged(this.hotbarCardKey, 'Key X / RMB');
      this.hotbarCardIcon.replaceChildren(createToolIconSvg('erase', 20));
      setTextIfChanged(this.hotbarCardTitle, 'Erase Structure');
      setTextIfChanged(this.hotbarCardCost, '50% Refund');
      setDataIfChanged(this.hotbarCardCost, 'mode', 'tool');
      setDataIfChanged(this.hotbarCardCost, 'affordable', 'true');
      stats.push(
        { label: 'Action', value: 'Dismantle', tone: 'danger' },
        { label: 'Refund', value: '50% Cost', tone: 'ok' },
      );
      setTextIfChanged(
        this.hotbarCardDesc,
        'Click or drag to dismantle buildings and recover half their credit cost. Right-click works from any tool.',
      );
    } else if (target.tool === 'center') {
      setDataIfChanged(this.hotbarCard, 'category', 'tools');
      setTextIfChanged(this.hotbarCardCat, 'TOOLS · CAMERA');
      setTextIfChanged(this.hotbarCardKey, 'Key C');
      this.hotbarCardIcon.replaceChildren(createToolIconSvg('center', 20));
      setTextIfChanged(this.hotbarCardTitle, 'Center on Core');
      setTextIfChanged(this.hotbarCardCost, 'Keeps Zoom');
      setDataIfChanged(this.hotbarCardCost, 'mode', 'tool');
      setDataIfChanged(this.hotbarCardCost, 'affordable', 'true');
      stats.push(
        { label: 'Target', value: 'Core HQ', tone: 'accent' },
        { label: 'Zoom Level', value: 'Preserved', tone: 'ok' },
      );
      setTextIfChanged(
        this.hotbarCardDesc,
        'Pans the camera back to the Core inside the HUD-safe arena while preserving your current zoom level.',
      );
    } else {
      setDataIfChanged(this.hotbarCard, 'category', 'tools');
      setTextIfChanged(this.hotbarCardCat, 'TOOLS · REFERENCE');
      setTextIfChanged(this.hotbarCardKey, 'Click / Enter');
      this.hotbarCardIcon.replaceChildren(createToolIconSvg('legend', 20));
      setTextIfChanged(this.hotbarCardTitle, 'Controls & Shortcuts');
      setTextIfChanged(this.hotbarCardCost, 'Popover');
      setDataIfChanged(this.hotbarCardCost, 'mode', 'tool');
      setDataIfChanged(this.hotbarCardCost, 'affordable', 'true');
      stats.push(
        { label: 'Camera', value: 'WASD + Scroll' },
        { label: 'Reticle', value: 'Canvas + Arrows' },
      );
      setTextIfChanged(
        this.hotbarCardDesc,
        'Opens the full keyboard, mouse, and touch shortcut reference popover.',
      );
    }

    this.hotbarCardStats.replaceChildren();
    for (let i = 0; i < stats.length; i++) {
      const stat = stats[i];
      if (stat === undefined) continue;
      const cell = createEl('div', 'pf-inspector-stat');
      cell.append(
        createEl('dt', 'pf-inspector-stat-label', stat.label),
        createEl('dd', 'pf-inspector-stat-val', stat.value),
      );
      if (stat.tone !== undefined) {
        cell.dataset['tone'] = stat.tone;
      }
      this.hotbarCardStats.appendChild(cell);
    }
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
    if (this.copyStatusTimerId !== null) {
      window.clearTimeout(this.copyStatusTimerId);
      this.copyStatusTimerId = null;
    }
    this.clearHotbarCardTimers();
    this.legendReturnFocusEl = null;
    this.devReturnFocusEl = null;
    this.timelineReturnFocusEl = null;
    this.hotbarCardTarget = null;
    hidePopoverSafe(this.menuPopover);
    hidePopoverSafe(this.controlsPopover);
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
    this.matchCoreHpVal.textContent = `${formatInt(snapshot.coreHp)}/${formatInt(snapshot.coreMaxHp)} (-${formatInt(snapshot.coreDamageTaken)} dmg)`;
    this.matchKillsVal.textContent = formatInt(snapshot.totalKilled);
    this.matchPeakIncomeVal.textContent = `+${formatInt(snapshot.peakIncomePerSec)}/s`;
    this.matchLostVal.textContent = `${formatInt(snapshot.buildingsDestroyed)} / ${formatInt(snapshot.pylonsLost)}`;
    this.matchSeedVal.textContent = String(snapshot.seed);
    const isRemote = snapshot.telemetry?.clockMode === 'remote';
    const coop = snapshot.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const isCoopNonHost = isCoopConnected && coop?.role !== 'host';
    const isSpectator = isCoopConnected && coop?.role === 'spectator';
    const canRemoteRewind = isCoopConnected && !isSpectator;
    this.rewindRetryBtn.hidden =
      (isRemote ? displayTick <= 0 : displayTick <= this.lastKnownMinTick) ||
      (isRemote && !canRemoteRewind);

    if (this.retrySameSeedBtn.disabled !== isCoopNonHost) {
      this.retrySameSeedBtn.disabled = isCoopNonHost;
    }
    if (this.newSeedDialogBtn.disabled !== isCoopNonHost) {
      this.newSeedDialogBtn.disabled = isCoopNonHost;
    }
    this.retrySameSeedBtn.title = isCoopNonHost
      ? 'Host-only in Co-op'
      : 'Restart this seed from 0:00';
    this.newSeedDialogBtn.title = isCoopNonHost
      ? 'Host-only in Co-op'
      : 'Start a new deterministic seed';
    setTextIfChanged(
      this.continueDialogBtn,
      isSpectator ? 'Close Scorecard' : 'Continue Sandbox',
    );

    // Emphasize New Seed on Victory and Retry Same Seed on Defeat (or Rewind / Close for guests & spectators)
    this.retrySameSeedBtn.classList.toggle('pf-btn-accent', !isVictory && !isCoopNonHost);
    this.newSeedDialogBtn.classList.toggle('pf-btn-accent', isVictory && !isCoopNonHost);
    this.retrySameSeedBtn.autofocus = !isVictory && !isCoopNonHost;
    this.newSeedDialogBtn.autofocus = isVictory && !isCoopNonHost;

    if (!this.matchDialog.open && this.dismissedOutcome !== status) {
      this.hideHotbarCard();
      if (this.legendDrawerOpen) {
        this.setLegendDrawerOpen(false);
      }
      hidePopoverSafe(this.menuPopover);
      hidePopoverSafe(this.controlsPopover);
      this.matchDialog.returnValue = '';
      this.matchDialog.showModal();
      const preferredBtn = isVictory ? this.newSeedDialogBtn : this.retrySameSeedBtn;
      const focusTarget = !preferredBtn.disabled
        ? preferredBtn
        : !this.rewindRetryBtn.hidden && !this.rewindRetryBtn.disabled
          ? this.rewindRetryBtn
          : this.continueDialogBtn;
      focusTarget.focus();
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
    this.readyStartBtn.addEventListener('click', () => this.callbacks.onStartMatch());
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
        this.callbacks.onSetSeed?.(parsed);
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
        this.callbacks.onSelectPreset(entry.id);
      });
    }
    for (let i = 0; i < this.readyLayoutButtons.length; i++) {
      const entry = this.readyLayoutButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        this.callbacks.onSelectMapLayout?.(entry.id);
      });
    }

    this.timelinePillBtn.addEventListener('click', () => this.toggleTimelinePanel());
    this.timelineCloseBtn.addEventListener('click', () => this.setTimelineOpen(false));
    this.timelineBookmarkBtn.addEventListener('click', () => {
      const raw = Number.parseInt(this.scrubber.value, 10);
      const pinTick = Number.isFinite(raw) ? raw : this.lastKnownTick;
      if (!this.localBookmarks.includes(pinTick)) {
        this.localBookmarks = [...this.localBookmarks, pinTick]
          .sort((a, b) => a - b)
          .slice(-MAX_LOCAL_BOOKMARKS);
        this.lastPinsKey = '';
        if (this.lastSnapshot !== null) {
          this.updateTimelinePins(this.lastSnapshot);
        }
      }
    });

    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());
    this.legendToggleBtn.addEventListener('click', () => this.toggleLegendDrawer());
    this.legendCloseBtn.addEventListener('click', () => this.setLegendDrawerOpen(false));
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());
    this.shakeBtn.addEventListener('click', () => this.callbacks.onToggleShake());

    this.menuPopover.addEventListener('toggle', (event) => {
      const open =
        'newState' in event && typeof event.newState === 'string'
          ? event.newState === 'open'
          : isPopoverCurrentlyOpen(this.menuPopover);
      this.menuPopoverOpen = open;
      setAttrIfChanged(this.menuToggleBtn, 'aria-expanded', open ? 'true' : 'false');
      if (open && this.lastSnapshot !== null) {
        this.updateMenuPopover(this.lastSnapshot);
      }
    });

    this.controlsPopover.addEventListener('toggle', (event) => {
      const open =
        'newState' in event && typeof event.newState === 'string'
          ? event.newState === 'open'
          : isPopoverCurrentlyOpen(this.controlsPopover);
      setAttrIfChanged(this.controlsBtn, 'aria-expanded', open ? 'true' : 'false');
      if (open) {
        this.hideHotbarCard();
      }
    });

    this.devToggleBtn.addEventListener('click', () => {
      const nextOpen = !this.devDrawerOpen;
      this.setDevDrawerOpen(nextOpen);
      if (nextOpen) {
        hidePopoverSafe(this.menuPopover);
      }
    });

    this.stepBtn.addEventListener('click', () => this.callbacks.onStepOnce());
    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        this.callbacks.onSelectPreset(entry.id);
        hidePopoverSafe(this.menuPopover);
      });
    }
    for (let i = 0; i < this.menuLayoutButtons.length; i++) {
      const entry = this.menuLayoutButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        this.callbacks.onSelectMapLayout?.(entry.id);
        hidePopoverSafe(this.menuPopover);
      });
    }
    this.menuRetrySeedBtn.addEventListener('click', () => {
      this.callbacks.onRestartMatch();
      hidePopoverSafe(this.menuPopover);
    });
    this.resetBtn.addEventListener('click', () => {
      this.callbacks.onResetMap();
      hidePopoverSafe(this.menuPopover);
    });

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

    this.blueprintInspectBtn.addEventListener('pointerdown', (event) => {
      setDataIfChanged(
        this.blueprintStrip,
        'touchCue',
        event.pointerType === 'touch' ? 'true' : 'false',
      );
    });
    this.blueprintInspectBtn.addEventListener('click', () => {
      if (this.lastSnapshot?.activeTool === 'inspect') {
        this.callbacks.onSelectTool('place');
      } else {
        this.callbacks.onSelectTool('inspect');
      }
    });

    const bindHotbarCard = (
      btn: HTMLButtonElement,
      target: HotbarHoverTarget,
    ): void => {
      btn.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'touch') {
          this.hideHotbarCard();
          setDataIfChanged(this.blueprintStrip, 'touchCue', 'true');
        } else {
          setDataIfChanged(this.blueprintStrip, 'touchCue', 'false');
        }
      });
      btn.addEventListener('pointerenter', (event) => {
        if (event.pointerType === 'touch') return;
        this.scheduleShowHotbarCard(btn, target, false);
      });
      btn.addEventListener('pointerleave', () => {
        this.scheduleHideHotbarCard();
      });
      btn.addEventListener('focus', () => {
        if (btn.matches(':focus-visible')) {
          this.scheduleShowHotbarCard(btn, target, true);
        }
      });
      btn.addEventListener('blur', () => {
        this.scheduleHideHotbarCard();
      });
    };

    for (let i = 0; i < this.buildingButtons.length; i++) {
      const entry = this.buildingButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => this.callbacks.onSelectBuilding(entry.id));
      bindHotbarCard(entry.btn, { kind: 'building', buildingId: entry.id });
    }
    this.eraseToolBtn.addEventListener('click', () => this.callbacks.onSelectTool('remove'));
    bindHotbarCard(this.eraseToolBtn, { kind: 'tool', tool: 'erase' });
    this.centerBtn.addEventListener('click', () => this.callbacks.onCenterCamera());
    bindHotbarCard(this.centerBtn, { kind: 'tool', tool: 'center' });
    bindHotbarCard(this.controlsBtn, { kind: 'tool', tool: 'controls' });

    this.hotbarCard.addEventListener('pointerenter', () => {
      if (this.hotbarCardHideTimer !== null) {
        window.clearTimeout(this.hotbarCardHideTimer);
        this.hotbarCardHideTimer = null;
      }
    });
    this.hotbarCard.addEventListener('pointerleave', () => {
      this.scheduleHideHotbarCard();
    });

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
      this.callbacks.onBranchAtTick(tick, 'manual');
    });

    this.jumpLiveBtn.addEventListener('click', () => {
      this.isScrubbing = false;
      this.pendingRemoteScrubTick = null;
      if (this.lastKnownTick < this.lastKnownMaxTick) {
        this.callbacks.onJumpLive();
      }
    });

    const triggerExportReplay = (): void => {
      this.callbacks.onExportReplay?.();
    };
    this.exportReplayBtn.addEventListener('click', triggerExportReplay);
    this.timelineExportBtn.addEventListener('click', triggerExportReplay);

    const triggerImportReplay = (): void => {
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
              hidePopoverSafe(this.menuPopover);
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
    };
    this.importReplayBtn.addEventListener('click', triggerImportReplay);
    this.timelineImportBtn.addEventListener('click', triggerImportReplay);

    this.coopNameInput.addEventListener('change', () => {
      writePersistedDisplayName(this.coopNameInput.value);
    });
    this.coopSpectatorCheck.addEventListener('change', () => {
      if (this.lastSnapshot !== null) {
        this.updateMenuPopover(this.lastSnapshot);
      }
    });

    const showCopyFeedback = (label: string): void => {
      setTextIfChanged(this.coopCopyStatus, label);
      setDataIfChanged(this.coopCopyStatus, 'visible', 'true');
      if (this.copyStatusTimerId !== null) {
        window.clearTimeout(this.copyStatusTimerId);
      }
      this.copyStatusTimerId = window.setTimeout(() => {
        this.copyStatusTimerId = null;
        if (!this.disposed) {
          setDataIfChanged(this.coopCopyStatus, 'visible', 'false');
        }
      }, COPY_FEEDBACK_RESET_MS);
    };

    this.coopCopyInviteBtn.addEventListener('click', () => {
      const coop = this.lastSnapshot?.coopState;
      const activeRoom =
        coop?.phase === 'connected' || coop?.phase === 'connecting'
          ? coop.roomId
          : null;
      const targetRoom = (activeRoom ?? this.coopRoomInput.value).trim();
      if (targetRoom.length === 0) {
        return;
      }
      const url = new URL(window.location.href);
      url.search = '';
      url.hash = '';
      url.searchParams.set('room', targetRoom);
      const isSpectatorLink =
        activeRoom === null && this.coopSpectatorCheck.checked;
      if (isSpectatorLink) {
        url.searchParams.set('spectator', '1');
      }
      const inviteUrl = url.toString();
      this.coopCopyInviteBtn.dataset['lastCopiedUrl'] = inviteUrl;
      const feedbackText = isSpectatorLink
        ? 'Spectator link copied'
        : 'Invite link copied';

      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard !== undefined &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        void navigator.clipboard
          .writeText(inviteUrl)
          .then(() => {
            showCopyFeedback(feedbackText);
          })
          .catch(() => {
            showCopyFeedback(feedbackText);
          });
      } else {
        showCopyFeedback(feedbackText);
      }
    });

    const submitCoopConnect = (): void => {
      const coop = this.lastSnapshot?.coopState;
      if (coop?.phase === 'connected' || coop?.phase === 'connecting') {
        this.callbacks.onLeaveCoopRoom?.();
      } else {
        const intent = this.buildCoopJoinIntent();
        if (intent.roomId.length > 0) {
          this.callbacks.onJoinCoopRoom?.(intent);
        }
      }
    };
    this.coopConnectBtn.addEventListener('click', submitCoopConnect);
    this.coopRoomInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitCoopConnect();
      }
    });
    this.coopNameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitCoopConnect();
      }
    });

    this.coopApproveRewindBtn.addEventListener('click', () => {
      this.callbacks.onApproveCoopRewind?.();
    });
    this.topApproveRewindBtn.addEventListener('click', () => {
      this.callbacks.onApproveCoopRewind?.();
    });
    this.coopCancelRewindBtn.addEventListener('click', () => {
      this.callbacks.onCancelOrDeclineCoopRewind?.();
    });
    this.topCancelRewindBtn.addEventListener('click', () => {
      this.callbacks.onCancelOrDeclineCoopRewind?.();
    });

    const triggerSafeSpot = (): void => {
      if (this.latestSafeSpotTick >= 0) {
        this.callbacks.onBranchAtTick(this.latestSafeSpotTick, 'safe_spot');
      }
    };
    this.coopSafeSpotBtn.addEventListener('click', triggerSafeSpot);
    this.topSafeSpotBtn.addEventListener('click', triggerSafeSpot);
    this.topDismissSafeSpotBtn.addEventListener('click', () => {
      if (this.latestSafeSpotId > 0) {
        this.callbacks.onDismissSafeSpot?.(this.latestSafeSpotId);
      }
    });

    const triggerBugBundle = (): void => {
      this.callbacks.onExportBugBundle?.();
    };
    this.coopBugBundleBtn.addEventListener('click', triggerBugBundle);
    this.topBugBundleBtn.addEventListener('click', triggerBugBundle);

    this.topRejoinCoopBtn.addEventListener('click', () => {
      const roomId =
        this.lastSnapshot?.coopState?.roomId ?? this.coopRoomInput.value.trim();
      if (roomId.length > 0) {
        this.callbacks.onJoinCoopRoom?.(this.buildCoopJoinIntent(roomId));
      }
    });

    this.topReturnSoloBtn.addEventListener('click', () => {
      this.callbacks.onLeaveCoopRoom?.();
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
        const isRemote = this.lastSnapshot?.telemetry?.clockMode === 'remote';
        this.dismissedOutcome = isRemote
          ? this.matchDialog.dataset['outcome'] === 'victory'
            ? MATCH_STATUS_VICTORY
            : MATCH_STATUS_DEFEAT
          : MATCH_STATUS_ACTIVE;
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
