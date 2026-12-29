import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import type {
  ClientDiagnosticBugBundle,
  LockstepSyncMode,
} from '@terribleturtles/ironstep/net';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import type { DevBudgetWarning } from '@terribleturtles/ironstep/sim';
import type { IceTestMode } from './impairmentTransport.ts';
import type { LabDigestSlot } from './game/net/protocol.ts';
import type { VirtualNetProfile } from './game/net/virtualRelay.ts';
import { LAB_TICK_HZ, isSupportedLabTickHz } from './game/sim/labSim.ts';
import type { LabConfig, LabTickHz } from './game/sim/labSim.ts';
import {
  LabSessionController,
  applyDemoPresetSettings,
  applyTopologyChangeSettings,
  buildTab2LinkHref,
} from './sessionController.ts';
import type {
  DemoPresetId,
  LabControlSettings,
  LabDiagnosticSnapshot,
  TopologyMode,
} from './sessionController.ts';
import { ArenaRenderer } from './ui/arenaRenderer.ts';
import { SparklineChart } from './ui/sparkline.ts';
import { initToggletips } from './ui/toggletips.ts';
import type { ToggletipController } from './ui/toggletips.ts';

export interface LabDiagnosticApi {
  getSnapshot(): LabDiagnosticSnapshot;
  injectDesync(): Promise<ReplayBugBundleResult<LabConfig, LabDigestSlot> | null>;
  triggerBudgetSpike(): void;
  setImpairment(rttMs: number, jitterMs: number, lossPct: number): void;
  setSyncMode(mode: LockstepSyncMode): Promise<void>;
  setTickHz(hz: LabTickHz): Promise<void>;
  setAutoInputDelay(enabled: boolean): Promise<void>;
}

declare global {
  interface Window {
    __IRONSTEP_LAB__?: LabDiagnosticApi;
  }
}

export interface LabInitialQueryState {
  readonly topology: TopologyMode;
  readonly syncMode: LockstepSyncMode;
  readonly tickHz: LabTickHz;
  readonly autoInputDelay: boolean;
  readonly p2pEnabled: boolean;
  readonly autopilot: boolean;
  readonly splitView: boolean;
  readonly roomId: string;
  readonly userCustomizedRoom: boolean;
  readonly activePreset: DemoPresetId;
  readonly iceTestMode: IceTestMode;
  readonly customConnectTimeoutMs: number | undefined;
  readonly tamperGossipOnce: boolean;
  readonly profile: VirtualNetProfile;
}

interface LabDomRefs {
  readonly canvas: HTMLCanvasElement;
  readonly pillMode: HTMLSpanElement;
  readonly pillTransport: HTMLSpanElement;
  readonly pillSync: HTMLSpanElement;
  readonly pillTick: HTMLSpanElement;
  readonly storyBanner: HTMLDivElement;
  readonly btnViewSplit: HTMLButtonElement;
  readonly btnViewSingle: HTMLButtonElement;
  readonly btnXrayOn: HTMLButtonElement;
  readonly btnXrayOff: HTMLButtonElement;
  readonly lossHint: HTMLParagraphElement;
  readonly valRtt: HTMLElement;
  readonly valRb: HTMLElement;
  readonly valLead: HTMLElement;
  readonly valSim: HTMLElement;
  readonly kpiConfirmed: HTMLElement;
  readonly kpiDelay: HTMLElement;
  readonly kpiRollbacks: HTMLElement;
  readonly kpiMispreds: HTMLElement;
  readonly kpiDilation: HTMLElement;
  readonly kpiScore: HTMLElement;
  readonly verdict: HTMLDivElement;
  readonly details: HTMLDetailsElement;
  readonly json: HTMLPreElement;
  readonly advisorCount: HTMLSpanElement;
  readonly advisorList: HTMLUListElement;
  readonly selSession: HTMLSelectElement;
  readonly liveRow: HTMLDivElement;
  readonly inpRoom: HTMLInputElement;
  readonly btnNewRoom: HTMLButtonElement;
  readonly linkTab2: HTMLAnchorElement;
  readonly selSync: HTMLSelectElement;
  readonly selHz: HTMLSelectElement;
  readonly legendTickHz: HTMLSpanElement;
  readonly chkAutoDelay: HTMLInputElement;
  readonly chkP2p: HTMLInputElement;
  readonly chkAutopilot: HTMLInputElement;
  readonly rngRtt: HTMLInputElement;
  readonly rngJitter: HTMLInputElement;
  readonly rngLoss: HTMLInputElement;
  readonly lblRtt: HTMLSpanElement;
  readonly lblJitter: HTMLSpanElement;
  readonly lblLoss: HTMLSpanElement;
  readonly btnConnect: HTMLButtonElement;
  readonly btnDesync: HTMLButtonElement;
  readonly btnBudget: HTMLButtonElement;
  readonly btnReset: HTMLButtonElement;
  readonly sparkRttCanvas: HTMLCanvasElement;
  readonly sparkRbCanvas: HTMLCanvasElement;
  readonly sparkLeadCanvas: HTMLCanvasElement;
  readonly sparkSimCanvas: HTMLCanvasElement;
  readonly presetButtons: readonly HTMLButtonElement[];
}

function byId<T extends HTMLElement>(doc: Document, id: string, ctor: new () => T): T {
  const el = doc.getElementById(id);
  if (!(el instanceof ctor)) {
    throw new Error(`Missing expected element #${id}`);
  }
  return el;
}

function resolveLabDom(doc: Document): LabDomRefs {
  return {
    canvas: byId(doc, 'arena-canvas', HTMLCanvasElement),
    pillMode: byId(doc, 'pill-mode', HTMLSpanElement),
    pillTransport: byId(doc, 'pill-transport', HTMLSpanElement),
    pillSync: byId(doc, 'pill-sync', HTMLSpanElement),
    pillTick: byId(doc, 'pill-tick', HTMLSpanElement),
    storyBanner: byId(doc, 'story-banner', HTMLDivElement),
    btnViewSplit: byId(doc, 'btn-view-split', HTMLButtonElement),
    btnViewSingle: byId(doc, 'btn-view-single', HTMLButtonElement),
    btnXrayOn: byId(doc, 'btn-xray-on', HTMLButtonElement),
    btnXrayOff: byId(doc, 'btn-xray-off', HTMLButtonElement),
    lossHint: byId(doc, 'loss-hint', HTMLParagraphElement),
    valRtt: byId(doc, 'val-rtt', HTMLElement),
    valRb: byId(doc, 'val-rb', HTMLElement),
    valLead: byId(doc, 'val-lead', HTMLElement),
    valSim: byId(doc, 'val-sim', HTMLElement),
    kpiConfirmed: byId(doc, 'kpi-confirmed', HTMLElement),
    kpiDelay: byId(doc, 'kpi-delay', HTMLElement),
    kpiRollbacks: byId(doc, 'kpi-rollbacks', HTMLElement),
    kpiMispreds: byId(doc, 'kpi-mispreds', HTMLElement),
    kpiDilation: byId(doc, 'kpi-dilation', HTMLElement),
    kpiScore: byId(doc, 'kpi-score', HTMLElement),
    verdict: byId(doc, 'desync-verdict', HTMLDivElement),
    details: byId(doc, 'desync-details', HTMLDetailsElement),
    json: byId(doc, 'desync-json', HTMLPreElement),
    advisorCount: byId(doc, 'advisor-count', HTMLSpanElement),
    advisorList: byId(doc, 'advisor-list', HTMLUListElement),
    selSession: byId(doc, 'sel-session', HTMLSelectElement),
    liveRow: byId(doc, 'live-room-row', HTMLDivElement),
    inpRoom: byId(doc, 'inp-room', HTMLInputElement),
    btnNewRoom: byId(doc, 'btn-new-room', HTMLButtonElement),
    linkTab2: byId(doc, 'link-tab2', HTMLAnchorElement),
    selSync: byId(doc, 'sel-sync', HTMLSelectElement),
    selHz: byId(doc, 'sel-hz', HTMLSelectElement),
    legendTickHz: byId(doc, 'legend-tick-hz', HTMLSpanElement),
    chkAutoDelay: byId(doc, 'chk-autodelay', HTMLInputElement),
    chkP2p: byId(doc, 'chk-p2p', HTMLInputElement),
    chkAutopilot: byId(doc, 'chk-autopilot', HTMLInputElement),
    rngRtt: byId(doc, 'rng-rtt', HTMLInputElement),
    rngJitter: byId(doc, 'rng-jitter', HTMLInputElement),
    rngLoss: byId(doc, 'rng-loss', HTMLInputElement),
    lblRtt: byId(doc, 'lbl-rtt', HTMLSpanElement),
    lblJitter: byId(doc, 'lbl-jitter', HTMLSpanElement),
    lblLoss: byId(doc, 'lbl-loss', HTMLSpanElement),
    btnConnect: byId(doc, 'btn-connect', HTMLButtonElement),
    btnDesync: byId(doc, 'btn-desync', HTMLButtonElement),
    btnBudget: byId(doc, 'btn-budget', HTMLButtonElement),
    btnReset: byId(doc, 'btn-reset', HTMLButtonElement),
    sparkRttCanvas: byId(doc, 'spark-rtt', HTMLCanvasElement),
    sparkRbCanvas: byId(doc, 'spark-rb', HTMLCanvasElement),
    sparkLeadCanvas: byId(doc, 'spark-lead', HTMLCanvasElement),
    sparkSimCanvas: byId(doc, 'spark-sim', HTMLCanvasElement),
    presetButtons: Array.from(doc.querySelectorAll<HTMLButtonElement>('[data-preset]')),
  };
}

function generateFreshRoomId(): string {
  const suffix = Math.floor(Math.random() * 0x10000)
    .toString(36)
    .padStart(4, '0');
  return `lab-${suffix}`;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function parseClampedQueryInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

/** Parse Network Lab URL query parameters into validated initial control settings. */
export function parseLabInitialQuery(
  search: string,
  generateRoomId: () => string = generateFreshRoomId,
): LabInitialQueryState {
  const query = new URLSearchParams(search);
  const topology: TopologyMode = query.get('mode') === 'live' ? 'live' : 'sandbox';
  const syncMode: LockstepSyncMode = query.get('sync') === 'lockstep' ? 'lockstep' : 'rollback';
  const parsedQueryHz = Number(query.get('hz') ?? '');
  const tickHz: LabTickHz = isSupportedLabTickHz(parsedQueryHz) ? parsedQueryHz : LAB_TICK_HZ;
  const autoInputDelay = query.get('autoDelay') !== '0';
  const p2pEnabled = query.get('p2p') === '1' || query.get('p2p') === 'true';
  const autopilot = query.get('autopilot') !== '0';
  const splitView = topology === 'sandbox';

  const hasExplicitQueryRoom = query.has('room') && (query.get('room')?.trim() ?? '') !== '';
  const hasCustomQueryPreset =
    query.has('mode') ||
    query.has('sync') ||
    query.has('hz') ||
    query.has('rtt') ||
    query.has('jitter') ||
    query.has('loss') ||
    query.has('autoDelay') ||
    query.has('p2p');
  const activePreset: DemoPresetId = hasCustomQueryPreset ? 'custom' : 'wifi';

  const iceModeParam = query.get('iceMode');
  const iceTestMode: IceTestMode =
    iceModeParam === 'turn' || iceModeParam === 'reject' || iceModeParam === 'blackhole'
      ? iceModeParam
      : 'stun';
  const connectTimeoutMsParam = Number(query.get('connectTimeoutMs') ?? '');
  const customConnectTimeoutMs =
    Number.isFinite(connectTimeoutMsParam) && connectTimeoutMsParam >= 500
      ? Math.trunc(connectTimeoutMsParam)
      : undefined;
  const tamperGossipOnce = query.get('tamperGossip') === '1';

  const profile: VirtualNetProfile = {
    rttMs: parseClampedQueryInt(query.get('rtt'), topology === 'live' ? 0 : 25, 0, 300),
    jitterMs: parseClampedQueryInt(query.get('jitter'), topology === 'live' ? 0 : 5, 0, 100),
    lossPct: parseClampedQueryInt(query.get('loss'), 0, 0, 25),
  };

  return {
    topology,
    syncMode,
    tickHz,
    autoInputDelay,
    p2pEnabled,
    autopilot,
    splitView,
    roomId: hasExplicitQueryRoom ? (query.get('room') ?? 'lab-room') : generateRoomId(),
    userCustomizedRoom: hasExplicitQueryRoom,
    activePreset,
    iceTestMode,
    customConnectTimeoutMs,
    tamperGossipOnce,
    profile,
  };
}

export function formatBudgetWarningPlain(w: DevBudgetWarning): string {
  if (w.code === 'step_budget_exceeded') {
    return `Slow frame math: ${w.message} [${w.code}]`;
  }
  if (w.code === 'snapshot_oversized') {
    return `Oversized save state: ${w.message} [${w.code}]`;
  }
  return `[${w.code}] ${w.message}`;
}

export function formatPlainDesyncVerdict(
  result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
): string {
  if (!result.hasDrift) {
    return `All clear — canonical replay matched both players cleanly. [${result.verdict}]`;
  }
  const sub = result.driftedSubsystem ?? 'state';
  const slots = result.driftedSlots.map((s) => `Player ${s}`).join(' & ');
  const who = slots !== '' ? slots : 'A player';
  return `Caught! ${who} drifted out of sync in "${sub}" at tick ${result.replayedTick}. (${result.summary}) [${result.verdict}]`;
}

/**
 * Mounted UI controller for the Network Lab page.
 * Owns all DOM references, event listeners, render loop, and session bindings
 * with deterministic teardown via `dispose()`.
 */
export class LabViewController {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly dom: LabDomRefs;
  private readonly toggletips: ToggletipController;
  private readonly arenaRenderer: ArenaRenderer;
  private readonly sparkRtt: SparklineChart;
  private readonly sparkRb: SparklineChart;
  private readonly sparkLead: SparklineChart;
  private readonly sparkSim: SparklineChart;
  private readonly session: LabSessionController;
  private readonly uiListeners = new AbortController();
  private readonly diagnosticApi: LabDiagnosticApi;

  private readonly iceTestMode: IceTestMode;
  private readonly customConnectTimeoutMs: number | undefined;
  private readonly tamperGossipOnce: boolean;
  private readonly profile: VirtualNetProfile;
  private readonly renderedWarnings: DevBudgetWarning[] = [];

  private topology: TopologyMode;
  private syncMode: LockstepSyncMode;
  private tickHz: LabTickHz;
  private autoInputDelay: boolean;
  private p2pEnabled: boolean;
  private autopilot: boolean;
  private splitView: boolean;
  private xrayEnabled = true;
  private userCustomizedRoom: boolean;
  private activePreset: DemoPresetId;
  private presetSeq = 0;
  private lastSeenRollbackPulseCount = 0;
  private budgetFlashUntilMs = 0;
  private rafId = 0;
  private disposed = false;

  public constructor(doc: Document, win: Window) {
    this.doc = doc;
    this.win = win;
    this.dom = resolveLabDom(doc);
    this.toggletips = initToggletips(doc);
    this.arenaRenderer = new ArenaRenderer(this.dom.canvas);

    this.sparkRtt = new SparklineChart(this.dom.sparkRttCanvas, {
      color: '#38bdf8',
      maxCap: 220,
    });
    this.sparkRb = new SparklineChart(this.dom.sparkRbCanvas, {
      color: '#fb7185',
      maxCap: 12,
    });
    this.sparkLead = new SparklineChart(this.dom.sparkLeadCanvas, {
      color: '#a78bfa',
      maxCap: 12,
    });
    this.sparkSim = new SparklineChart(this.dom.sparkSimCanvas, {
      color: '#34d399',
      maxCap: 33.3,
      refLine: (1000 / LAB_TICK_HZ) * 0.6,
      refColor: '#f59e0b',
    });

    const initial = parseLabInitialQuery(win.location.search);
    this.topology = initial.topology;
    this.syncMode = initial.syncMode;
    this.tickHz = initial.tickHz;
    this.autoInputDelay = initial.autoInputDelay;
    this.p2pEnabled = initial.p2pEnabled;
    this.autopilot = initial.autopilot;
    this.splitView = initial.splitView;
    this.userCustomizedRoom = initial.userCustomizedRoom;
    this.activePreset = initial.activePreset;
    this.iceTestMode = initial.iceTestMode;
    this.customConnectTimeoutMs = initial.customConnectTimeoutMs;
    this.tamperGossipOnce = initial.tamperGossipOnce;
    this.profile = { ...initial.profile };

    this.dom.inpRoom.value = initial.roomId;
    this.applySlidersToDom();

    this.session = new LabSessionController({
      isAutopilot: () => this.autopilot,
      onPacketEvent: (ev) => this.arenaRenderer.pushPacket(ev, performance.now()),
      onBudgetWarning: (w) => this.renderBudgetWarning(w),
      onDesyncResult: (result, rawBundle) => this.renderDesyncResult(result, rawBundle),
      onDesyncError: (message) => {
        this.dom.verdict.className = 'verdict drift mono';
        this.dom.verdict.textContent = message;
      },
      onSessionReset: () => {
        this.clearBudgetWarningsUi();
        this.arenaRenderer.clear();
        this.lastSeenRollbackPulseCount = 0;
        this.dom.verdict.className = 'verdict mono';
        this.dom.verdict.textContent =
          'Clean — no desync detected. Click "Inject Desync" to trigger heartbeat alert and run replayBugBundle().';
        this.dom.details.hidden = true;
        this.sparkRtt.clear();
        this.sparkRb.clear();
        this.sparkLead.clear();
        this.sparkSim.clear();
        this.updateLabels();
      },
      onConnectError: (msg) => {
        this.dom.verdict.className = 'verdict drift mono';
        this.dom.verdict.textContent = `Session connect failed: ${msg}`;
        this.updateStoryFromCurrentSettings();
      },
      onSessionConnected: () => {
        this.updateStoryFromCurrentSettings();
      },
      onDesyncArmed: () => {
        const armedSlot = this.session.getPrimaryPeer()?.client.getState().slot || 1;
        this.dom.details.hidden = true;
        this.dom.verdict.className = 'verdict mono';
        this.dom.verdict.textContent =
          'Drift armed for next sim tick — waiting for heartbeat desync alert...';
        this.setStoryBanner(
          'warn',
          'Injecting sync bug...',
          `Corrupting Peer ${armedSlot} position on the next tick to see if the engine catches it automatically.`,
        );
      },
      onSessionTickHz: (nextHz) => {
        this.tickHz = nextHz;
        this.dom.selHz.value = String(nextHz);
        this.updateLabels();
      },
    });

    this.diagnosticApi = {
      getSnapshot: () =>
        this.session.getDiagnosticSnapshot(this.topology, this.syncMode, this.p2pEnabled),
      injectDesync: () => this.session.injectDesync(),
      triggerBudgetSpike: () => this.session.triggerBudgetSpike(),
      setImpairment: (rttMs: number, jitterMs: number, lossPct: number) => {
        this.profile.rttMs = rttMs;
        this.profile.jitterMs = jitterMs;
        this.profile.lossPct = lossPct;
        this.dom.rngRtt.value = String(rttMs);
        this.dom.rngJitter.value = String(jitterMs);
        this.dom.rngLoss.value = String(lossPct);
        this.updateLabels();
      },
      setSyncMode: async (mode: LockstepSyncMode) => {
        this.syncMode = mode;
        this.dom.selSync.value = mode;
        await this.startCurrentSession();
      },
      setTickHz: async (hz: LabTickHz) => {
        if (!isSupportedLabTickHz(hz)) {
          throw new RangeError(`Unsupported Lab tickHz: ${String(hz)}`);
        }
        this.tickHz = hz;
        this.dom.selHz.value = String(hz);
        await this.startCurrentSession();
      },
      setAutoInputDelay: async (enabled: boolean) => {
        this.autoInputDelay = enabled;
        this.dom.chkAutoDelay.checked = enabled;
        await this.startCurrentSession();
      },
    };
  }

  public start(): void {
    this.bindEventListeners();
    this.win.__IRONSTEP_LAB__ = this.diagnosticApi;
    void this.startCurrentSession();
    this.rafId = this.win.requestAnimationFrame(this.rafLoop);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.win.cancelAnimationFrame(this.rafId);
    this.uiListeners.abort();
    this.toggletips.dispose();
    this.session.teardown();
    if (this.win.__IRONSTEP_LAB__ === this.diagnosticApi) {
      delete this.win.__IRONSTEP_LAB__;
    }
  }

  private readonly rafLoop = (): void => {
    if (this.disposed) return;
    this.renderArenaAndTelemetry();
    this.rafId = this.win.requestAnimationFrame(this.rafLoop);
  };

  private setStoryBanner(tone: 'info' | 'warn' | 'danger', headline: string, body: string): void {
    this.dom.storyBanner.className = tone === 'info' ? 'story-banner' : `story-banner ${tone}`;
    this.dom.storyBanner.replaceChildren();
    const strong = this.doc.createElement('strong');
    strong.textContent = `${headline} `;
    this.dom.storyBanner.appendChild(strong);
    this.dom.storyBanner.appendChild(this.doc.createTextNode(body));
  }

  private syncPresetButtons(): void {
    for (let i = 0; i < this.dom.presetButtons.length; i += 1) {
      const btn = this.dom.presetButtons[i];
      if (btn === undefined) continue;
      const isCurrent = btn.dataset['preset'] === this.activePreset;
      btn.classList.toggle('active', isCurrent);
      btn.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
    }
  }

  private syncViewButtons(): void {
    const splitAvailable = this.topology === 'sandbox';
    this.dom.btnViewSplit.disabled = !splitAvailable;
    const effectiveSplit = this.splitView && splitAvailable;
    this.dom.btnViewSplit.classList.toggle('active', effectiveSplit);
    this.dom.btnViewSplit.setAttribute('aria-pressed', effectiveSplit ? 'true' : 'false');
    this.dom.btnViewSingle.classList.toggle('active', !effectiveSplit);
    this.dom.btnViewSingle.setAttribute('aria-pressed', !effectiveSplit ? 'true' : 'false');

    this.dom.btnXrayOn.classList.toggle('active', this.xrayEnabled);
    this.dom.btnXrayOn.setAttribute('aria-pressed', this.xrayEnabled ? 'true' : 'false');
    this.dom.btnXrayOff.classList.toggle('active', !this.xrayEnabled);
    this.dom.btnXrayOff.setAttribute('aria-pressed', !this.xrayEnabled ? 'true' : 'false');
  }

  private updateStoryFromCurrentSettings(): void {
    const connectError = this.session.getLastConnectError();
    if (connectError !== null) {
      const isFull = connectError.includes('409') || connectError.toLowerCase().includes('full');
      this.setStoryBanner(
        'danger',
        isFull ? 'That room is already full!' : 'Connection failed:',
        isFull
          ? 'Click "New" next to Room ID to generate a fresh empty room, or switch back to In-Page 2P Sandbox.'
          : connectError,
      );
      return;
    }
    const verdict = this.session.getLastDesyncVerdict();
    if (verdict?.hasDrift === true) {
      const driftedWho =
        verdict.driftedSlots.length > 0
          ? verdict.driftedSlots.map((s) => `Peer ${s}`).join(' & ')
          : 'a peer';
      this.setStoryBanner(
        'danger',
        'Sync bug caught!',
        `Ironstep froze the match history, replayed it from tick 0, and proved ${driftedWho} drifted inside "${verdict.driftedSubsystem ?? 'state'}".`,
      );
      return;
    }
    if (performance.now() < this.budgetFlashUntilMs) {
      this.setStoryBanner(
        'warn',
        'Performance Watchdog triggered!',
        'We intentionally slowed down a frame and inflated a snapshot—the advisor caught both spikes in the right sidebar.',
      );
      return;
    }
    if (this.topology === 'live') {
      this.setStoryBanner(
        'info',
        'Live 2-Tab Mode:',
        'Open "Tab 2 ↗" on the right to play across two real browser tabs connected through your local Node server.',
      );
      return;
    }
    if (this.syncMode === 'lockstep' && this.profile.rttMs >= 140) {
      this.setStoryBanner(
        'warn',
        this.activePreset === 'ocean-lockstep' ? 'Ocean Lag · Lockstep:' : 'Custom Lag · Lockstep:',
        `At ${this.profile.rttMs} ms ping, Lockstep waits for the server before moving. Click anywhere on the arena to feel the delay—then switch to Rollback to compare!`,
      );
      return;
    }
    if (this.syncMode === 'rollback' && this.profile.rttMs >= 140) {
      this.setStoryBanner(
        'info',
        this.activePreset === 'ocean-rollback' ? 'Ocean Lag · Rollback:' : 'Custom Lag · Rollback:',
        `At ${this.profile.rttMs} ms ping, P1 still responds instantly! Click anywhere on Pane 1 to steer and watch the dashed SERVER ring and flying packets catch up.`,
      );
      return;
    }
    this.setStoryBanner(
      'info',
      this.activePreset === 'wifi' ? 'Smooth Wi-Fi:' : 'Custom Network:',
      'Both screens run the exact same game math—watch the tiny cyan/amber input packets fly across the center wire. Click the arena or press WASD anytime to steer P1.',
    );
  }

  private updateLabels(): void {
    this.dom.lblRtt.textContent = `${this.profile.rttMs} ms`;
    this.dom.lblJitter.textContent = `${this.profile.jitterMs} ms`;
    this.dom.lblLoss.textContent = `${this.profile.lossPct}%`;
    this.dom.lossHint.hidden = this.p2pEnabled || this.profile.lossPct <= 0;
    this.dom.liveRow.hidden = this.topology !== 'live';
    this.dom.linkTab2.href = buildTab2LinkHref({
      roomId: this.dom.inpRoom.value,
      syncMode: this.syncMode,
      tickHz: this.tickHz,
      p2pEnabled: this.p2pEnabled,
      autoInputDelay: this.autoInputDelay,
      profile: this.profile,
      iceTestMode: this.iceTestMode,
    });
    this.dom.pillMode.textContent =
      this.topology === 'live' ? `LIVE · ${this.dom.inpRoom.value.trim()}` : 'SANDBOX 2P';
    this.dom.pillSync.textContent = `${this.syncMode.toUpperCase()} · ${this.tickHz} Hz`;
    this.dom.legendTickHz.textContent = `${this.tickHz} Hz`;
    const tickMs = 1000 / this.tickHz;
    this.sparkSim.setScale(tickMs, tickMs * 0.6);
    this.syncViewButtons();
    this.syncPresetButtons();
    this.updateStoryFromCurrentSettings();
  }

  private clearBudgetWarningsUi(): void {
    this.renderedWarnings.length = 0;
    this.budgetFlashUntilMs = 0;
    this.dom.advisorCount.textContent = '0 warns';
    this.dom.advisorCount.className = 'pill mono';
    this.dom.advisorList.replaceChildren();
    const li = this.doc.createElement('li');
    li.className = 'muted';
    li.textContent = 'Nominal — zero budget warnings.';
    this.dom.advisorList.appendChild(li);
  }

  private renderBudgetWarning(warning: DevBudgetWarning): void {
    this.renderedWarnings.unshift(warning);
    if (this.renderedWarnings.length > 20) this.renderedWarnings.pop();
    this.budgetFlashUntilMs = performance.now() + 1400;
    this.dom.advisorCount.textContent = `${this.renderedWarnings.length} warn${this.renderedWarnings.length === 1 ? '' : 's'}`;
    this.dom.advisorCount.className =
      this.renderedWarnings.length > 0 ? 'pill warn mono' : 'pill mono';
    this.dom.advisorList.replaceChildren();
    for (let i = 0; i < this.renderedWarnings.length; i += 1) {
      const w = this.renderedWarnings[i];
      if (w === undefined) continue;
      const li = this.doc.createElement('li');
      li.textContent = formatBudgetWarningPlain(w);
      this.dom.advisorList.appendChild(li);
    }
    this.updateStoryFromCurrentSettings();
  }

  private renderDesyncResult(
    result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
    rawBundle: ClientDiagnosticBugBundle<LabDigestSlot>,
  ): void {
    this.dom.verdict.className = result.hasDrift ? 'verdict drift mono' : 'verdict clean mono';
    this.dom.verdict.textContent = formatPlainDesyncVerdict(result);
    this.dom.details.hidden = false;
    this.dom.json.textContent = JSON.stringify(
      {
        verdict: result.verdict,
        driftedSlots: result.driftedSlots,
        driftedSubsystem: result.driftedSubsystem,
        replayedTick: result.replayedTick,
        finalRootHex: `0x${(result.finalHashes.root >>> 0).toString(16).padStart(8, '0')}`,
        desyncComparison: result.desyncComparison,
        clientComparison: result.clientComparison,
        serverBundleTick: rawBundle.serverBundle.currentTick,
      },
      null,
      2,
    );
    const players = this.session.getPrimaryPeer()?.host.getFrontFrame()?.meta.hud?.players;
    if (players !== undefined && result.hasDrift) {
      const driftedSlot =
        result.driftedSlots[0] ?? (this.session.getPrimaryPeer()?.client.getState().slot || 1);
      const driftedPlayer = players[driftedSlot - 1] ?? players[0];
      if (driftedPlayer !== undefined) {
        this.arenaRenderer.triggerDesyncBurst(
          driftedPlayer.xQ10,
          driftedPlayer.yQ10,
          performance.now(),
        );
      }
    }
    this.updateStoryFromCurrentSettings();
  }

  private startCurrentSession(): Promise<boolean> {
    return this.session.start({
      topology: this.topology,
      syncMode: this.syncMode,
      tickHz: this.tickHz,
      autoInputDelay: this.autoInputDelay,
      p2pEnabled: this.p2pEnabled,
      roomId: this.dom.inpRoom.value,
      profile: this.profile,
      iceTestMode: this.iceTestMode,
      customConnectTimeoutMs: this.customConnectTimeoutMs,
      tamperGossipOnce: this.tamperGossipOnce,
    });
  }

  private renderArenaAndTelemetry(): void {
    const nowMs = performance.now();
    const primaryPeer = this.session.getPrimaryPeer();
    const botPeer = this.session.getBotPeer();
    const p1Frame = primaryPeer?.host.getFrontFrame() ?? null;
    const p2Frame = botPeer?.host.getFrontFrame() ?? null;
    const p1Hud = p1Frame?.meta.hud;
    const p2Hud = p2Frame?.meta.hud;

    let rttMs = this.topology === 'sandbox' ? this.profile.rttMs : 0;
    let lead = 0;
    let p1RollbackCount = 0;
    let p1LocalSlot = 1;
    const p2RollbackCount = botPeer?.client.getRollbackNetMetrics()?.rollbackCount ?? 0;

    if (primaryPeer !== null) {
      const state = primaryPeer.client.getState();
      const tel = primaryPeer.host.getTelemetry();
      const metrics = primaryPeer.client.getRollbackNetMetrics();
      const links = primaryPeer.client.getPeerLinkStates();
      const transport = summarizeNetTransport(state, links, { p2pEnabled: this.p2pEnabled });

      this.dom.pillTransport.textContent = transport.label;
      this.dom.pillTransport.className = transport.mode === 'p2p' ? 'pill accent' : 'pill';
      this.dom.pillTick.textContent = `t=${tel?.tick ?? state.appliedTick}`;

      rttMs = metrics?.rttMs ?? rttMs;
      const rbDepth = this.session.consumePendingRollbackDepth();
      p1RollbackCount = metrics?.rollbackCount ?? 0;
      p1LocalSlot = state.slot || 1;
      lead = metrics?.predictionFrames ?? 0;
      const simMs = tel?.simEmaMs ?? 0;

      if (p1RollbackCount > this.lastSeenRollbackPulseCount) {
        this.lastSeenRollbackPulseCount = p1RollbackCount;
        const localIdx =
          p1Hud !== undefined && p1LocalSlot >= 1 && p1LocalSlot <= p1Hud.players.length
            ? p1LocalSlot - 1
            : 0;
        const remoteIdx =
          p1Hud !== undefined && p1Hud.players.length > 1
            ? localIdx === 0
              ? 1
              : 0
            : localIdx;
        const remotePlayer = p1Hud?.players[remoteIdx] ?? p1Hud?.players[0];
        if (remotePlayer !== undefined && rbDepth > 0) {
          this.arenaRenderer.triggerRollbackPulse(
            remotePlayer.xQ10,
            remotePlayer.yQ10,
            rbDepth,
            nowMs,
          );
        }
      }

      this.dom.valRtt.textContent = `${Math.round(rttMs)} ms`;
      this.dom.valRb.textContent = `${rbDepth} f`;
      this.dom.valLead.textContent = `${lead} f`;
      this.dom.valSim.textContent = `${simMs.toFixed(2)} ms`;
      this.dom.kpiConfirmed.textContent = String(metrics?.confirmedTick ?? state.appliedTick);
      this.dom.kpiDelay.textContent = `${metrics?.inputDelayTicks ?? 0} f`;
      this.dom.kpiRollbacks.textContent = String(p1RollbackCount);
      this.dom.kpiMispreds.textContent = String(metrics?.mispredictionCount ?? 0);
      this.dom.kpiDilation.textContent = `${(metrics?.clockDilationPct ?? 0).toFixed(1)}%`;
      if (p1Hud !== undefined) {
        this.dom.kpiScore.textContent = String(p1Hud.score);
      }

      this.sparkRtt.push(rttMs);
      this.sparkRb.push(rbDepth);
      this.sparkLead.push(lead);
      this.sparkSim.push(simMs);
      this.sparkRtt.draw();
      this.sparkRb.draw();
      this.sparkLead.draw();
      this.sparkSim.draw();
    }

    this.arenaRenderer.draw({
      nowMs,
      syncMode: this.syncMode,
      tickHz: this.session.getActiveTickHz(),
      splitView: this.splitView && this.topology === 'sandbox',
      xrayEnabled: this.xrayEnabled,
      p1Hud,
      p1Tick: p1Frame?.meta.tick ?? 0,
      p1RollbackCount,
      p1LocalSlot,
      p1ConfirmedHud: this.session.getLastConfirmedHud(),
      p2Hud,
      p2Tick: p2Frame?.meta.tick ?? 0,
      p2RollbackCount,
      pointerTarget: this.session.getPointerTarget(),
      predictionLead: lead,
      rttMs,
      hasDrift: this.session.getLastDesyncVerdict()?.hasDrift === true,
      driftedSlots: this.session.getLastDesyncVerdict()?.driftedSlots ?? [],
      driftArmed: this.session.isDriftArmed(),
      budgetFlashUntilMs: this.budgetFlashUntilMs,
    });
  }

  private readControlSettings(): LabControlSettings {
    return {
      topology: this.topology,
      syncMode: this.syncMode,
      tickHz: this.tickHz,
      autoInputDelay: this.autoInputDelay,
      p2pEnabled: this.p2pEnabled,
      autopilot: this.autopilot,
      profile: { ...this.profile },
    };
  }

  private writeControlSettings(next: LabControlSettings): void {
    this.topology = next.topology;
    this.syncMode = next.syncMode;
    this.tickHz = next.tickHz;
    this.autoInputDelay = next.autoInputDelay;
    this.p2pEnabled = next.p2pEnabled;
    this.autopilot = next.autopilot;
    this.profile.rttMs = next.profile.rttMs;
    this.profile.jitterMs = next.profile.jitterMs;
    this.profile.lossPct = next.profile.lossPct;
  }

  private applySlidersToDom(): void {
    this.dom.rngRtt.value = String(this.profile.rttMs);
    this.dom.rngJitter.value = String(this.profile.jitterMs);
    this.dom.rngLoss.value = String(this.profile.lossPct);
    this.dom.selSession.value = this.topology;
    this.dom.selSync.value = this.syncMode;
    this.dom.selHz.value = String(this.tickHz);
    this.dom.chkAutoDelay.checked = this.autoInputDelay;
    this.dom.chkP2p.checked = this.p2pEnabled;
    this.dom.chkAutopilot.checked = this.autopilot;
  }

  private async applyDemoPreset(preset: Exclude<DemoPresetId, 'custom'>): Promise<void> {
    const myPresetSeq = ++this.presetSeq;
    this.activePreset = preset;
    const needsReset = this.session.needsResetForDemo();
    const next = applyDemoPresetSettings(this.readControlSettings(), preset, needsReset);

    if (preset === 'wifi' || preset === 'ocean-rollback' || preset === 'ocean-lockstep') {
      this.writeControlSettings(next);
      this.applySlidersToDom();
      await this.startCurrentSession();
      return;
    }
    if (preset === 'desync') {
      if (this.topology !== 'sandbox' || needsReset) {
        this.writeControlSettings(next);
        this.applySlidersToDom();
        const ok = await this.startCurrentSession();
        if (!ok || myPresetSeq !== this.presetSeq) return;
      }
      this.syncPresetButtons();
      await this.session.injectDesync();
      return;
    }
    if (preset === 'overload') {
      if (needsReset) {
        this.writeControlSettings(next);
        this.applySlidersToDom();
        const ok = await this.startCurrentSession();
        if (!ok || myPresetSeq !== this.presetSeq) return;
      }
      this.syncPresetButtons();
      this.session.triggerBudgetSpike();
    }
  }

  private bindEventListeners(): void {
    const { signal } = this.uiListeners;

    for (let i = 0; i < this.dom.presetButtons.length; i += 1) {
      const btn = this.dom.presetButtons[i];
      if (btn === undefined) continue;
      btn.addEventListener(
        'click',
        () => {
          const id = btn.dataset['preset'];
          if (
            id === 'wifi' ||
            id === 'ocean-rollback' ||
            id === 'ocean-lockstep' ||
            id === 'desync' ||
            id === 'overload'
          ) {
            void this.applyDemoPreset(id);
          }
        },
        { signal },
      );
    }

    this.dom.btnXrayOn.addEventListener(
      'click',
      () => {
        this.xrayEnabled = true;
        this.syncViewButtons();
        this.renderArenaAndTelemetry();
      },
      { signal },
    );

    this.dom.btnXrayOff.addEventListener(
      'click',
      () => {
        this.xrayEnabled = false;
        this.syncViewButtons();
        this.renderArenaAndTelemetry();
      },
      { signal },
    );

    this.dom.btnViewSplit.addEventListener(
      'click',
      () => {
        this.splitView = true;
        this.syncViewButtons();
        this.renderArenaAndTelemetry();
      },
      { signal },
    );

    this.dom.btnViewSingle.addEventListener(
      'click',
      () => {
        this.splitView = false;
        this.syncViewButtons();
        this.renderArenaAndTelemetry();
      },
      { signal },
    );

    this.dom.selSession.addEventListener(
      'change',
      () => {
        this.activePreset = 'custom';
        const nextTopology: TopologyMode =
          this.dom.selSession.value === 'live' ? 'live' : 'sandbox';
        this.writeControlSettings(
          applyTopologyChangeSettings(this.readControlSettings(), nextTopology),
        );
        if (this.topology === 'live') {
          if (!this.userCustomizedRoom) {
            this.dom.inpRoom.value = generateFreshRoomId();
          }
          this.applySlidersToDom();
        }
        void this.startCurrentSession();
      },
      { signal },
    );

    this.dom.selSync.addEventListener(
      'change',
      () => {
        this.activePreset = 'custom';
        this.syncMode = this.dom.selSync.value === 'lockstep' ? 'lockstep' : 'rollback';
        void this.startCurrentSession();
      },
      { signal },
    );

    this.dom.selHz.addEventListener(
      'change',
      () => {
        this.activePreset = 'custom';
        const parsed = Number(this.dom.selHz.value);
        this.tickHz = isSupportedLabTickHz(parsed) ? parsed : LAB_TICK_HZ;
        void this.startCurrentSession();
      },
      { signal },
    );

    this.dom.chkAutoDelay.addEventListener(
      'change',
      () => {
        this.activePreset = 'custom';
        this.autoInputDelay = this.dom.chkAutoDelay.checked;
        void this.startCurrentSession();
      },
      { signal },
    );

    this.dom.chkP2p.addEventListener(
      'change',
      () => {
        this.activePreset = 'custom';
        this.p2pEnabled = this.dom.chkP2p.checked;
        void this.startCurrentSession();
      },
      { signal },
    );

    this.dom.chkAutopilot.addEventListener(
      'change',
      () => {
        this.autopilot = this.dom.chkAutopilot.checked;
        if (this.autopilot) {
          this.session.clearPointerTarget();
        }
      },
      { signal },
    );

    this.dom.rngRtt.addEventListener(
      'input',
      () => {
        this.activePreset = 'custom';
        this.profile.rttMs = Number(this.dom.rngRtt.value);
        this.updateLabels();
      },
      { signal },
    );

    this.dom.rngJitter.addEventListener(
      'input',
      () => {
        this.activePreset = 'custom';
        this.profile.jitterMs = Number(this.dom.rngJitter.value);
        this.updateLabels();
      },
      { signal },
    );

    this.dom.rngLoss.addEventListener(
      'input',
      () => {
        this.activePreset = 'custom';
        this.profile.lossPct = Number(this.dom.rngLoss.value);
        this.updateLabels();
      },
      { signal },
    );

    this.dom.inpRoom.addEventListener(
      'input',
      () => {
        this.userCustomizedRoom = true;
        this.updateLabels();
      },
      { signal },
    );

    this.dom.btnNewRoom.addEventListener(
      'click',
      () => {
        this.userCustomizedRoom = true;
        this.dom.inpRoom.value = generateFreshRoomId();
        this.updateLabels();
        if (this.topology === 'live') {
          void this.startCurrentSession();
        }
      },
      { signal },
    );

    this.dom.btnConnect.addEventListener(
      'click',
      () => {
        void this.startCurrentSession();
      },
      { signal },
    );

    this.dom.btnDesync.addEventListener(
      'click',
      () => {
        this.activePreset = 'desync';
        this.syncPresetButtons();
        void this.session.injectDesync();
      },
      { signal },
    );

    this.dom.btnBudget.addEventListener(
      'click',
      () => {
        void this.applyDemoPreset('overload');
      },
      { signal },
    );

    this.dom.btnReset.addEventListener(
      'click',
      () => {
        if (this.activePreset === 'desync' || this.activePreset === 'overload') {
          this.activePreset = 'custom';
        }
        void this.startCurrentSession();
      },
      { signal },
    );

    // Interactive Click / Drag Steering on Arena Canvas
    const steerToPointer = (ev: PointerEvent, isNewClick: boolean): void => {
      const tile = this.arenaRenderer.clientPointToP1Tile(ev.clientX, ev.clientY, isNewClick);
      if (tile === null) return;
      if (this.autopilot) {
        this.autopilot = false;
        this.dom.chkAutopilot.checked = false;
      }
      const existing = this.session.getPointerTarget();
      this.session.setPointerTarget({
        xTile: tile.xTile,
        yTile: tile.yTile,
        active: true,
        clickedAtMs: isNewClick ? performance.now() : (existing?.clickedAtMs ?? performance.now()),
      });
      this.session.flushLocalManualInput();
    };

    this.dom.canvas.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.button !== 0) return;
        if (this.arenaRenderer.clientPointToP1Tile(ev.clientX, ev.clientY, true) === null) {
          return;
        }
        this.session.setPointerDown(true);
        try {
          this.dom.canvas.setPointerCapture(ev.pointerId);
        } catch {
          // Ignore synthetic events without an active pointer ID
        }
        steerToPointer(ev, true);
      },
      { signal },
    );

    this.dom.canvas.addEventListener(
      'pointermove',
      (ev) => {
        if (!this.session.isPointerDown()) return;
        steerToPointer(ev, false);
      },
      { signal },
    );

    const onPointerEnd = (): void => {
      this.session.setPointerDown(false);
    };
    this.dom.canvas.addEventListener('pointerup', onPointerEnd, { signal });
    this.dom.canvas.addEventListener('pointercancel', onPointerEnd, { signal });
    this.dom.canvas.addEventListener('lostpointercapture', onPointerEnd, { signal });

    this.win.addEventListener(
      'keydown',
      (ev: KeyboardEvent) => {
        if (isEditableEventTarget(ev.target)) {
          return;
        }
        if (
          ev.code === 'KeyW' ||
          ev.code === 'KeyA' ||
          ev.code === 'KeyS' ||
          ev.code === 'KeyD' ||
          ev.code === 'ArrowUp' ||
          ev.code === 'ArrowDown' ||
          ev.code === 'ArrowLeft' ||
          ev.code === 'ArrowRight'
        ) {
          this.session.addPressedKey(ev.code);
          if (this.autopilot) {
            this.autopilot = false;
            this.dom.chkAutopilot.checked = false;
          }
          this.session.flushLocalManualInput();
        }
      },
      { signal },
    );

    this.win.addEventListener(
      'keyup',
      (ev: KeyboardEvent) => {
        if (this.session.removePressedKey(ev.code)) {
          this.session.flushLocalManualInput();
        }
      },
      { signal },
    );

    this.win.addEventListener(
      'blur',
      () => {
        this.session.handleWindowBlur();
      },
      { signal },
    );
  }
}

export function mountLabApp(doc: Document = document, win: Window = window): LabViewController {
  const controller = new LabViewController(doc, win);
  controller.start();
  return controller;
}
